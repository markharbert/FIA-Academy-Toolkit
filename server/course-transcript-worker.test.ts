import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "./db";
import { processCourseTranscript } from "./course-transcript-worker";
import { markManualCourseTranscript, withCourseTranscriptLock } from "./course-transcript-lock";
import { bunnyEmbedUrl } from "../shared/bunny-video";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getImportedVideoTranscript } from "./imported-video-transcription";
import type { CourseTranscriptSegments } from "../shared/schema";

after(() => pool.end());
const transcript = { text: "A useful lesson.", language: "en", source: "Vimeo captions · imported automatically", cues: [{ startSeconds: 0, text: "A useful lesson." }] };

test("automatic transcript jobs protect real lesson data and recover without retranscribing", async t => {
  const expectedUrl = bunnyEmbedUrl("123", "11111111-1111-4111-8111-111111111111");
  const client = await pool.connect();
  try {
    // Session-local tables only: no real course or import job is changed.
    await client.query(`CREATE TEMP TABLE course_lessons (
      id text PRIMARY KEY,title text,content text,video_url text,transcript_text text,
      transcript_language text,transcript_source text,transcript_updated_at timestamp,
      transcript_cues jsonb,transcript_chapters jsonb,transcript_chapters_generated_at timestamp,updated_at timestamp
    )`);
    await client.query(`CREATE TEMP TABLE course_video_migrations (
      lesson_id text PRIMARY KEY,library_id text,bunny_id text,source_url text,status text,
      transcript_status text DEFAULT 'pending',transcript_attempts int DEFAULT 0,
      transcript_error text,transcript_next_attempt_at timestamp,transcript_draft jsonb,transcript_segments jsonb
    )`);
    let generated = 0, synced = 0;
    const deps = {
      lock: async <T>(_id: string, work: (connection: typeof client) => Promise<T>) => work(client),
      bunny: { libraryId: "123", syncChapters: async () => { synced++; return 1; },
        transcriptSource: async () => { throw new Error("Audio should not be fetched in this test"); } },
      transcript: async () => { generated++; return transcript; },
      chapters: async () => [{ startSeconds: 0, title: "Introduction" }],
    };
    async function reset() {
      await client.query("TRUNCATE course_lessons,course_video_migrations");
      await client.query("INSERT INTO course_lessons (id,title,content,video_url) VALUES ('lesson','Original title','Unsaved-safe content',$1)", [expectedUrl]);
      await client.query("INSERT INTO course_video_migrations (lesson_id,library_id,bunny_id,source_url,status) VALUES ('lesson','123','11111111-1111-4111-8111-111111111111','https://vimeo.com/123456789','completed')");
      generated = 0; synced = 0;
    }
    async function row() { return (await client.query("SELECT * FROM course_video_migrations JOIN course_lessons ON id=lesson_id")).rows[0]; }
    const requested: number[] = [], temporaryFiles: string[] = [];
    let segmentCount = 3;
    const audioDeps = {
      ...deps,
      bunny: { ...deps.bunny, transcriptSource: async () => ({
        link: "https://private.invalid/audio?token=never-persist",
        durationMinutes: 25,
      }) },
      transcript: (videoId: string, generate: Parameters<typeof getImportedVideoTranscript>[1]) =>
        getImportedVideoTranscript(videoId, generate, { list: async () => [] }),
      extract: async (_url: string, directory: string, prefix: string, duration = 600) => {
        const segmentPaths = Array.from({ length: segmentCount }, (_, i) => path.join(directory, `${prefix}-${i}.mp3`));
        temporaryFiles.push(...segmentPaths);
        await Promise.all(segmentPaths.map(file => fs.writeFile(file, "test audio")));
        return { success: true, segmentPaths, segmentDurationSeconds: duration };
      },
      transcribe: async (_file: string, offset = 0) => {
        requested.push(offset);
        return { text: `Section ${offset}.`, language: "en", cues: [{ startSeconds: offset, text: `Section ${offset}.` }] };
      },
    };
    const checkpoint: CourseTranscriptSegments = {
      version: 1, libraryId: "123", bunnyId: "11111111-1111-4111-8111-111111111111",
      segmentDurationSeconds: 600, segmentCount: 3, sourceDurationSeconds: 1500,
      segments: [{ text: "Already paid.", language: "en", cues: [{ startSeconds: 0, text: "Already paid." }] }],
    };
    async function seedCheckpoint(value: unknown = checkpoint) {
      await client.query("UPDATE course_video_migrations SET transcript_segments=$1::jsonb", [JSON.stringify(value)]);
    }
    async function assertCleaned() {
      for (const file of temporaryFiles.splice(0)) await assert.rejects(fs.access(file), { code: "ENOENT" });
    }
    await t.test("imports a timed transcript and chapters without changing the video or lesson content", async () => {
      await reset(); await processCourseTranscript("lesson", deps);
      const result = await row();
      assert.equal(result.transcript_status, "complete");
      assert.equal(result.transcript_text, transcript.text);
      assert.deepEqual(result.transcript_cues, transcript.cues);
      assert.equal(result.title, "Original title");
      assert.equal(result.content, "Unsaved-safe content");
      assert.equal(result.video_url, expectedUrl);
      assert.equal(synced, 1);
      assert.equal(result.transcript_draft, null);
    });
    await t.test("preserves an existing transcript without paying for generation", async () => {
      await reset();
      await seedCheckpoint();
      await client.query("UPDATE course_lessons SET transcript_text='Manually corrected transcript'");
      await processCourseTranscript("lesson", deps);
      assert.equal((await row()).transcript_text, "Manually corrected transcript");
      assert.equal((await row()).transcript_status, "complete");
      assert.equal(generated, 0);
      assert.equal((await row()).transcript_segments, null);
    });
    await t.test("resumes only unfinished sections after a restart with an early section committed", async () => {
      await reset(); requested.length = 0;
      // Simulate the process disappearing before it can record a retry status.
      const crashClient = Object.create(client);
      crashClient.query = (sql: string, values: unknown[]) => {
        if (sql.includes("transcript_next_attempt_at=CASE")) throw new Error("Process stopped");
        return client.query(sql, values);
      };
      await assert.rejects(processCourseTranscript("lesson", {
        ...audioDeps,
        lock: async (_id, work) => work(crashClient),
        transcribe: async (file, offset) => {
          if (offset === 600) {
            assert.equal((await row()).transcript_segments.segments.length, 1);
            throw new Error("Process stopped");
          }
          return audioDeps.transcribe(file, offset);
        },
      }), /Process stopped/);
      assert.equal((await row()).transcript_status, "processing");
      assert.equal((await row()).transcript_draft, null);
      await assertCleaned();
      requested.length = 0;
      await processCourseTranscript("lesson", audioDeps);
      assert.deepEqual(requested, [600, 1200]);
      const result = await row();
      assert.equal(result.transcript_status, "complete");
      assert.deepEqual(result.transcript_cues.map((cue: { startSeconds: number }) => cue.startSeconds), [0, 600, 1200]);
      assert.equal(result.transcript_segments, null);
      assert.equal(result.transcript_draft, null);
      await assertCleaned();
    });
    await t.test("keeps two completed sections after a later provider failure and requests only the last section", async () => {
      await reset(); requested.length = 0;
      await processCourseTranscript("lesson", { ...audioDeps, transcribe: async (file, offset) => {
        if (offset === 1200) throw new Error("503 https://private.invalid?token=hidden");
        return audioDeps.transcribe(file, offset);
      } });
      const failed = await row();
      assert.equal(failed.transcript_status, "pending");
      assert.ok(failed.transcript_next_attempt_at);
      assert.equal(failed.transcript_segments.segments.length, 2);
      assert.doesNotMatch(JSON.stringify(failed.transcript_segments), /private|token|mp3/);
      assert.doesNotMatch(failed.transcript_error, /private|hidden/);
      await assertCleaned();
      requested.length = 0;
      await processCourseTranscript("lesson", audioDeps);
      assert.deepEqual(requested, [1200]);
      assert.equal((await row()).transcript_text, "Section 0. Section 600. Section 1200.");
      assert.equal((await row()).transcript_segments, null);
      await assertCleaned();
    });
    await t.test("rejects checkpoints for other videos or segmentation settings and malformed results", async () => {
      for (const patch of [
        { version: 2 }, { libraryId: "other" }, { bunnyId: randomUUID() },
        { segmentDurationSeconds: 1200 }, { segmentCount: 2 }, { sourceDurationSeconds: 1501 },
        { segments: [{ text: "bad", language: "en", cues: [{ startSeconds: -1, text: "bad" }] }] },
        { segments: Array(4).fill(checkpoint.segments[0]) },
      ]) {
        await reset(); requested.length = 0;
        await seedCheckpoint({ ...checkpoint, ...patch });
        await processCourseTranscript("lesson", audioDeps);
        assert.deepEqual(requested, [0, 600, 1200], JSON.stringify(patch));
        assert.equal((await row()).transcript_status, "complete");
        await assertCleaned();
      }
    });
    await t.test("checks the actual extraction duration and segment count before reuse", async () => {
      await reset(); requested.length = 0;
      await seedCheckpoint();
      segmentCount = 2;
      try {
        await processCourseTranscript("lesson", { ...audioDeps, extract: (url, dir, prefix) => audioDeps.extract(url, dir, prefix, 300) });
        assert.deepEqual(requested, [0, 300]);
      } finally { segmentCount = 3; }
      await assertCleaned();
    });
    await t.test("keeps completed segments through retry exhaustion and reuses them on an explicit retry", async () => {
      await reset(); requested.length = 0;
      const failing = { ...audioDeps, transcribe: async (file: string, offset = 0) => {
        if (offset === 600) throw new Error("503 unavailable");
        return audioDeps.transcribe(file, offset);
      } };
      for (let attempt = 0; attempt < 4; attempt++) await processCourseTranscript("lesson", failing);
      assert.equal((await row()).transcript_attempts, 3);
      assert.equal((await row()).transcript_status, "failed");
      assert.equal((await row()).transcript_next_attempt_at, null);
      assert.deepEqual(requested, [0]);
      // Same reset as the admin retry route: retaining paid progress is intentional.
      await client.query("UPDATE course_video_migrations SET transcript_status='pending',transcript_attempts=0,transcript_error=NULL,transcript_next_attempt_at=NULL");
      requested.length = 0;
      await processCourseTranscript("lesson", audioDeps);
      assert.deepEqual(requested, [600, 1200]);
      await assertCleaned();
    });
    await t.test("reuses the full draft after chapters fail and clears segment progress on completion", async () => {
      await reset(); requested.length = 0;
      await processCourseTranscript("lesson", { ...audioDeps, chapters: async () => { throw new Error("503 unavailable"); } });
      assert.equal((await row()).transcript_segments.segments.length, 3);
      assert.ok((await row()).transcript_draft);
      requested.length = 0;
      await processCourseTranscript("lesson", audioDeps);
      assert.deepEqual(requested, []);
      assert.equal((await row()).transcript_segments, null);
      await assertCleaned();
    });
    await t.test("clears saved sections when an admin supplies a transcript", async () => {
      await reset(); await seedCheckpoint();
      t.mock.method(pool, "query", client.query.bind(client));
      try { await markManualCourseTranscript("lesson"); }
      finally { t.mock.restoreAll(); }
      assert.equal((await row()).transcript_segments, null);
      assert.equal((await row()).transcript_status, "complete");
    });
    await t.test("cleans partial audio on extraction failure without losing saved progress", async () => {
      await reset(); await seedCheckpoint();
      await processCourseTranscript("lesson", { ...audioDeps, extract: async (_url, directory, prefix) => {
        const partial = path.join(directory, `${prefix}-partial.mp3`);
        temporaryFiles.push(partial);
        await fs.writeFile(partial, "partial audio");
        return { success: false };
      } });
      assert.equal((await row()).transcript_status, "failed");
      assert.deepEqual((await row()).transcript_segments, checkpoint);
      await assertCleaned();
    });
    await t.test("reuses saved generation after a provider failure during chapter sync", async () => {
      await reset();
      await processCourseTranscript("lesson", { ...deps, bunny: { ...deps.bunny, syncChapters: async () => { throw new Error("503 temporarily unavailable"); } } });
      assert.equal((await row()).transcript_status, "pending");
      assert.ok((await row()).transcript_next_attempt_at);
      assert.deepEqual((await row()).transcript_draft, transcript);
      await processCourseTranscript("lesson", deps);
      assert.equal((await row()).transcript_status, "complete");
      assert.equal(generated, 1);
    });
    await t.test("does not attach a transcript if the video changed while generation was running", async () => {
      await reset();
      await processCourseTranscript("lesson", { ...deps, chapters: async () => {
        await client.query("UPDATE course_lessons SET video_url='https://example.invalid/new-video'");
        return [];
      } });
      assert.equal((await row()).transcript_status, "failed");
      assert.equal((await row()).transcript_text, null);
      assert.match((await row()).transcript_error, /Newer edits were preserved/);
    });
    await t.test("keeps a newer manual transcript if another writer changes it", async () => {
      await reset();
      await processCourseTranscript("lesson", { ...deps, chapters: async () => {
        await client.query("UPDATE course_lessons SET transcript_text='Newer correction',transcript_updated_at=NOW()");
        return [];
      } });
      assert.equal((await row()).transcript_text, "Newer correction");
      assert.equal((await row()).transcript_status, "failed");
    });
    await t.test("stops after three temporary failures and never stores upstream secrets", async () => {
      await reset();
      const failing = { ...deps, transcript: async () => { throw new Error("503 quota configuration changed https://private.invalid?token=hidden"); } };
      for (let attempt = 0; attempt < 3; attempt++) await processCourseTranscript("lesson", failing);
      const result = await row();
      assert.equal(result.transcript_attempts, 3);
      assert.equal(result.transcript_status, "failed");
      assert.equal(result.transcript_next_attempt_at, null);
      assert.doesNotMatch(result.transcript_error, /hidden|scheduled/);
    });
    await t.test("does not backfill idle historical videos or regenerate deliberately removed transcripts", async () => {
      for (const status of ["idle", "skipped"]) {
        await reset();
        await client.query("UPDATE course_video_migrations SET transcript_status=$1", [status]);
        await processCourseTranscript("lesson", deps);
        assert.equal((await row()).transcript_text, null);
        assert.equal(generated, 0);
      }
    });
  } finally { client.release(true); }
});

test("manual operations and automatic generation cannot hold the same lesson lock", async () => {
  const id = randomUUID();
  await withCourseTranscriptLock(id, async () => {
    const second = await withCourseTranscriptLock(id, async () => "should not run");
    assert.equal(second, null);
  });
  await assert.rejects(() => withCourseTranscriptLock(id, async () => { throw new Error("interrupted"); }), /interrupted/);
  assert.equal(await withCourseTranscriptLock(id, async () => "released"), "released");
});
