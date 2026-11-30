import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { CourseTranscriptSegments } from "../shared/schema";
import { pool } from "./db";
import { BunnyStream, bunnyConfiguration } from "./bunny";
import { bunnyEmbedUrl } from "../shared/bunny-video";
import { extractVimeoVideoId } from "./vimeo";
import { extractRemoteAudioSegments } from "./ffmpeg";
import { generateLessonChapters, transcribeAudioWithTimestamps } from "./ai";
import { getImportedVideoTranscript, withAutomaticTranscriptionSlot } from "./imported-video-transcription";
import { withCourseTranscriptLock } from "./course-transcript-lock";

let running: Promise<void> | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
const directory = path.join(process.cwd(), "generated-artifacts", "course-transcripts");
const segmentDurationSeconds = 600;
// Bump the version if audio encoding, timestamp offsets, or segmentation changes.
const checkpointSchema = z.object({
  version: z.literal(1),
  libraryId: z.string(),
  bunnyId: z.string(),
  segmentDurationSeconds: z.number().finite().positive(),
  segmentCount: z.number().int().positive(),
  sourceDurationSeconds: z.number().finite().nonnegative().nullable(),
  segments: z.array(z.object({
    text: z.string(),
    language: z.string(),
    cues: z.array(z.object({ startSeconds: z.number().finite().nonnegative(), text: z.string() })),
  })),
});

type Dependencies = {
  lock?: typeof withCourseTranscriptLock;
  bunny?: Pick<BunnyStream, "libraryId" | "syncChapters" | "transcriptSource">;
  transcript?: typeof getImportedVideoTranscript;
  chapters?: typeof generateLessonChapters;
  extract?: typeof extractRemoteAudioSegments;
  transcribe?: typeof transcribeAudioWithTimestamps;
};

export async function processCourseTranscript(lessonId: string, deps: Dependencies = {}) {
  return (deps.lock || withCourseTranscriptLock)(lessonId, async client => {
    const result = await client.query(`SELECT m.*,l.video_url,l.transcript_text,l.transcript_updated_at,l.transcript_chapters
      FROM course_video_migrations m JOIN course_lessons l ON l.id=m.lesson_id
      WHERE m.lesson_id=$1 AND m.status='completed'
      AND m.transcript_status IN ('pending','processing')`, [lessonId]);
    const row = result.rows[0];
    if (!row) return;
    const files: string[] = [];
    const prefix = `lesson-${lessonId}-${crypto.randomBytes(6).toString("hex")}`;
    try {
      const bunny = deps.bunny || new BunnyStream();
      const expectedUrl = bunnyEmbedUrl(row.library_id, row.bunny_id);
      if (row.library_id !== bunny.libraryId || row.video_url !== expectedUrl) throw new Error("The lesson video changed. Its previous video's transcript was not applied.");
      if (row.transcript_attempts >= 3) throw new Error("Automatic transcription could not finish after three attempts. Please retry the transcript.");
      await client.query(`UPDATE course_video_migrations SET transcript_status='processing',
        transcript_attempts=transcript_attempts+1,transcript_error=NULL WHERE lesson_id=$1`, [lessonId]);
      if (row.transcript_text?.trim()) {
        if (row.transcript_chapters?.length) await bunny.syncChapters(row.bunny_id, row.transcript_chapters);
        await client.query("UPDATE course_video_migrations SET transcript_status='complete',transcript_error=NULL,transcript_draft=NULL,transcript_segments=NULL,transcript_next_attempt_at=NULL WHERE lesson_id=$1", [lessonId]);
        return;
      }
      const videoId = extractVimeoVideoId(row.source_url);
      if (!videoId) throw new Error("The original Vimeo video could not be identified.");
      const transcript = row.transcript_draft || await (deps.transcript || getImportedVideoTranscript)(videoId, async () => {
        const source = await bunny.transcriptSource(row.bunny_id);
        await fs.mkdir(directory, { recursive: true });
        const extracted = await (deps.extract || extractRemoteAudioSegments)(source.link, directory,
          prefix, segmentDurationSeconds,
          source.durationMinutes ? source.durationMinutes * 60 : undefined, undefined, source.referer);
        files.push(...(extracted.segmentPaths || []));
        if (!extracted.success || !extracted.segmentPaths?.length) throw new Error("The imported video's audio could not be extracted.");
        const identity = {
          version: 1 as const,
          libraryId: row.library_id,
          bunnyId: row.bunny_id,
          segmentDurationSeconds: extracted.segmentDurationSeconds || segmentDurationSeconds,
          segmentCount: extracted.segmentPaths.length,
          sourceDurationSeconds: source.durationMinutes ? source.durationMinutes * 60 : null,
        };
        const previous = checkpointSchema.safeParse(row.transcript_segments);
        const checkpoint: CourseTranscriptSegments = previous.success &&
          Object.entries(identity).every(([key, value]) => previous.data[key as keyof typeof identity] === value) &&
          previous.data.segments.length <= identity.segmentCount
          ? previous.data : { ...identity, segments: [] };
        // Discard incompatible progress before doing any more paid work. Never
        // persist temporary paths, signed source URLs, or provider responses.
        const saveCheckpoint = () => client.query(
          "UPDATE course_video_migrations SET transcript_segments=$2::jsonb WHERE lesson_id=$1",
          [lessonId, JSON.stringify(checkpoint)]);
        await saveCheckpoint();
        const segments = checkpoint.segments;
        for (let index = segments.length; index < extracted.segmentPaths.length; index++) {
          segments.push(await withAutomaticTranscriptionSlot(() => (deps.transcribe || transcribeAudioWithTimestamps)(
            extracted.segmentPaths![index], index * identity.segmentDurationSeconds)));
          // Commit each successful section before requesting the next one.
          await saveCheckpoint();
        }
        return {
          text: segments.map(segment => segment.text).join(" "),
          cues: segments.flatMap(segment => segment.cues),
          language: segments.find(segment => segment.language)?.language || "",
        };
      });
      // Reuse completed transcription if chapter generation or Bunny sync needs
      // another attempt; a provider outage must not charge for transcription twice.
      if (!row.transcript_draft) await client.query(
        "UPDATE course_video_migrations SET transcript_draft=$2::jsonb WHERE lesson_id=$1",
        [lessonId, JSON.stringify(transcript)]);
      const chapters = await withAutomaticTranscriptionSlot(() => (deps.chapters || generateLessonChapters)(transcript.cues));
      await bunny.syncChapters(row.bunny_id, chapters);
      const saved = await client.query(`UPDATE course_lessons SET transcript_text=$2,transcript_language=$3,
        transcript_source=$4,transcript_updated_at=NOW(),transcript_cues=$5::jsonb,
        transcript_chapters=$6::jsonb,transcript_chapters_generated_at=NOW(),updated_at=NOW()
        WHERE id=$1 AND video_url=$7 AND COALESCE(transcript_text,'')=$8
          AND transcript_updated_at IS NOT DISTINCT FROM $9 RETURNING id`,
      [lessonId, transcript.text, transcript.language || null, transcript.source,
        JSON.stringify(transcript.cues), JSON.stringify(chapters), expectedUrl,
        row.transcript_text || "", row.transcript_updated_at]);
      if (!saved.rowCount) throw new Error("The lesson transcript or video changed. Newer edits were preserved.");
      await client.query("UPDATE course_video_migrations SET transcript_status='complete',transcript_error=NULL,transcript_next_attempt_at=NULL,transcript_draft=NULL,transcript_segments=NULL WHERE lesson_id=$1", [lessonId]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Automatic transcription failed.";
      const transient = /429|quota|rate limit|temporar|timeout|timed out|50[234]|fetch failed/i.test(message);
      const retry = transient && row.transcript_attempts + 1 < 3;
      // Never retain signed media URLs or upstream response bodies in job errors.
      const publicErrors = [
        "The lesson video changed. Its previous video's transcript was not applied.",
        "Automatic transcription could not finish after three attempts. Please retry the transcript.",
        "The original Vimeo video could not be identified.",
        "No timestamped speech was found in the imported video.",
        "The imported video's audio could not be extracted.",
        "The lesson transcript or video changed. Newer edits were preserved.",
      ];
      const safeError = publicErrors.includes(message)
        ? message : transient ? retry ? "The transcription provider is temporarily unavailable. Automatic retry is scheduled." : "The transcription provider is still unavailable. Please retry the transcript."
          : "Could not prepare the transcript. Check Vimeo caption access, Bunny playback, and the Gemini connection, then retry.";
      await client.query(`UPDATE course_video_migrations SET transcript_status=$2,transcript_error=$3,
        transcript_next_attempt_at=CASE WHEN $4::boolean THEN NOW()+INTERVAL '5 minutes' ELSE NULL END WHERE lesson_id=$1`,
      [lessonId, retry ? "pending" : "failed", safeError, retry]);
    } finally {
      await Promise.all(files.map(file => fs.unlink(file).catch(() => undefined)));
      // Also clean partial segments if ffmpeg failed before returning its list.
      const partial = await fs.readdir(directory).catch(() => [] as string[]);
      await Promise.all(partial.filter(file => file.startsWith(prefix)).map(file => fs.unlink(path.join(directory, file)).catch(() => undefined)));
    }
  });
}

export function wakeCourseTranscriptWorker() {
  if (running) return running;
  if (!bunnyConfiguration().configured) return Promise.resolve();
  running = (async () => {
    const { rows } = await pool.query(`SELECT lesson_id FROM course_video_migrations
      WHERE status='completed' AND transcript_status IN ('pending','processing')
        AND (transcript_next_attempt_at IS NULL OR transcript_next_attempt_at<=NOW())
      ORDER BY updated_at,lesson_id LIMIT 4`);
    for (const row of rows) {
      if (await processCourseTranscript(row.lesson_id) !== null) break;
    }
  })().catch(() => console.warn("[Course transcripts] Work is saved and will resume on the next pass."))
    .finally(() => { running = undefined; });
  return running;
}

export function startCourseTranscriptWorker() {
  if (timer) return;
  timer = setInterval(() => void wakeCourseTranscriptWorker(), 5000);
  timer.unref();
  void wakeCourseTranscriptWorker();
}
