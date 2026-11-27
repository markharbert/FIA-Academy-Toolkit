import { fetchVimeoTranscript, listVimeoTextTracks } from "./vimeo";
import type { TimestampedTranscript } from "./ai";
import { formatTranscriptParagraphs } from "../shared/transcript-format";

let active = 0;
const waiters: Array<() => void> = [];

/** Share the automatic AI budget across course and Training Library imports. */
export async function withAutomaticTranscriptionSlot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= 3) await new Promise<void>(resolve => waiters.push(resolve));
  else active++;
  try { return await work(); }
  finally {
    const next = waiters.shift();
    if (next) next();
    else active--;
  }
}

type Caption = TimestampedTranscript & { name?: string };
type Dependencies = {
  list?: typeof listVimeoTextTracks;
  fetch?: (videoId: string, trackId: string) => Promise<Caption>;
};

export async function getImportedVideoTranscript(
  videoId: string, generate: () => Promise<TimestampedTranscript>, deps: Dependencies = {},
): Promise<TimestampedTranscript & { source: string }> {
  let tracks: Awaited<ReturnType<typeof listVimeoTextTracks>> = [];
  try { tracks = await (deps.list || listVimeoTextTracks)(videoId); }
  catch (error) {
    // Avoid replacing a temporarily unavailable free caption with an AI request.
    if (/429|rate limit|timeout|timed out|50[234]|fetch failed/i.test(String(error))) throw new Error("Vimeo captions are temporarily unavailable. The transcript will retry.");
    // Inaccessible captions are not usable; the imported audio is still available.
  }
  tracks.sort((a, b) => Number(/^en(?:-|$)/i.test(b.language)) - Number(/^en(?:-|$)/i.test(a.language)));
  for (const track of tracks) {
    try {
      const transcript = await (deps.fetch || fetchVimeoTranscript)(videoId, track.id);
      if (transcript.text.trim() && transcript.cues.length &&
          transcript.cues.every(cue => Number.isFinite(cue.startSeconds) && cue.startSeconds >= 0 && cue.text.trim())) {
        return { ...transcript, text: formatTranscriptParagraphs(transcript.text), source: `Vimeo captions${track.language ? ` · ${track.language}` : ""} · imported automatically` };
      }
    } catch (error) {
      if (/429|rate limit|timeout|timed out|50[234]|fetch failed/i.test(String(error))) throw new Error("Vimeo captions are temporarily unavailable. The transcript will retry.");
    }
  }
  const transcript = await generate();
  if (!transcript.text.trim() || !transcript.cues.length) throw new Error("No timestamped speech was found in the imported video.");
  return { ...transcript, text: formatTranscriptParagraphs(transcript.text), source: "Gemini audio transcription · generated automatically during import" };
}
