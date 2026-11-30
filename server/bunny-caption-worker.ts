import { createHash } from "node:crypto";
import type { Express, RequestHandler } from "express";
import { pool } from "./db";
import { BunnyError, BunnyStream, bunnyConfiguration } from "./bunny";
import { bunnyEmbedUrl, parseBunnyVideoUrl } from "../shared/bunny-video";
import type { LessonTranscriptCue } from "../shared/schema";
import type { PoolClient } from "pg";

// Per-video state survives transcript removal, video replacement and record deletion.
// A source fingerprint avoids repeated API writes; failures retry without any AI calls.
export const captionTableSql = `CREATE TABLE IF NOT EXISTS bunny_caption_sync (
  video_url text PRIMARY KEY, fingerprint text, error text,
  suppressed boolean NOT NULL DEFAULT false,
  request_version integer NOT NULL DEFAULT 0, completed_version integer NOT NULL DEFAULT 0,
  next_attempt_at timestamp, updated_at timestamp NOT NULL DEFAULT NOW()
)`;

type Source = { video_url: string; transcript_cues: LessonTranscriptCue[] | null; transcript_language: string | null };
export function captionSourceFingerprint(rows: Source[]) {
  const versions = [...new Set(rows.map(row => JSON.stringify([row.transcript_cues || [], row.transcript_language || ""])))];
  if (versions.length > 1) throw new Error("This Bunny video is shared by records with different transcripts. Make their saved timestamps and language match before syncing.");
  return createHash("sha256").update(versions[0] || JSON.stringify([[], ""])).digest("hex");
}

// Normalize supported player/play aliases and drop ephemeral playback parameters.
const canonicalUrlSql = `('https://player.mediadelivery.net/embed/' || lower(substring(video_url from
  '(?i)^https://(?:player|iframe)\\.mediadelivery\\.net/(?:embed|play)/([1-9][0-9]*/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:/?(?:[?#].*)?)$')))`;
const sourcesSql = `SELECT ${canonicalUrlSql} AS video_url,transcript_cues,transcript_language FROM course_lessons
  UNION ALL SELECT ${canonicalUrlSql} AS video_url,transcript_cues,transcript_language FROM training_replays`;

type CaptionDependencies = {
  bunny?: Pick<BunnyStream, "libraryId" | "syncCaptions">;
  database?: { connect: () => Promise<Pick<PoolClient, "query" | "release">> };
  remove?: boolean;
};
export async function syncBunnyCaptionVideo(url: string, force = false, deps: CaptionDependencies = {}) {
  const ref = parseBunnyVideoUrl(url);
  const bunny = deps.bunny || new BunnyStream();
  if (!ref || ref.libraryId !== bunny.libraryId) return;
  url = bunnyEmbedUrl(ref.libraryId, ref.videoId);
  const client = await (deps.database || pool).connect();
  let locked = false;
  try {
    if (force) {
      // Intent must be durable even if another process currently owns the video.
      // A generation counter prevents that older upload from acknowledging this action.
      await client.query(`INSERT INTO bunny_caption_sync(video_url,suppressed,request_version)
        VALUES($1,$2,1) ON CONFLICT(video_url) DO UPDATE SET
        suppressed=EXCLUDED.suppressed,request_version=bunny_caption_sync.request_version+1,
        error=NULL,next_attempt_at=NULL`, [url, deps.remove === true]);
    }
    locked = (await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [`bunny-captions:${url}`])).rows[0].locked;
    if (!locked) return;
    // Record intent before the provider call, including when its response is lost.
    await client.query("INSERT INTO bunny_caption_sync(video_url) VALUES($1) ON CONFLICT DO NOTHING", [url]);
    const state = (await client.query("SELECT * FROM bunny_caption_sync WHERE video_url=$1", [url])).rows[0];
    if (!force && state.next_attempt_at && new Date(state.next_attempt_at).getTime() > Date.now()) return;
    const rows: Source[] = (await client.query(`SELECT * FROM (${sourcesSql}) sources WHERE video_url=$1`, [url])).rows;
    try {
      const fingerprint = state.suppressed ? "disabled" : captionSourceFingerprint(rows);
      if (!force && state.fingerprint === fingerprint && !state.error && state.request_version === state.completed_version) {
        await client.query("UPDATE bunny_caption_sync SET updated_at=NOW() WHERE video_url=$1", [url]);
        return;
      }
      await bunny.syncCaptions(ref.videoId, state.suppressed ? [] : rows[0]?.transcript_cues || [], state.suppressed ? undefined : rows[0]?.transcript_language);
      await client.query("UPDATE bunny_caption_sync SET fingerprint=$2,completed_version=$3,error=NULL,next_attempt_at=NULL,updated_at=NOW() WHERE video_url=$1", [url, fingerprint, state.request_version]);
    } catch (error) {
      const safe = error instanceof BunnyError ? error.message
        : error instanceof Error && /^(This Bunny video is shared|Save a valid caption|No usable saved|Bunny has not supplied)/.test(error.message)
          ? error.message : "Bunny subtitles could not be synced. The transcript is safe; retry shortly.";
      await client.query("UPDATE bunny_caption_sync SET error=$2,next_attempt_at=NOW()+INTERVAL '5 minutes',updated_at=NOW() WHERE video_url=$1 AND request_version=$3", [url, safe, state.request_version]);
    }
  } finally {
    let destroy = false;
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`bunny-captions:${url}`]); }
      catch { destroy = true; }
    }
    client.release(destroy);
  }
}

let running = false;
export async function wakeBunnyCaptionWorker() {
  if (running || !bunnyConfiguration().configured) return;
  running = true;
  try {
    // Rotate through a bounded batch; only these videos' saved cues enter memory.
    const { rows } = await pool.query(`WITH desired AS (
      SELECT DISTINCT ${canonicalUrlSql} AS video_url FROM (
        SELECT video_url FROM course_lessons UNION ALL SELECT video_url FROM training_replays) catalog)
      SELECT COALESCE(d.video_url,s.video_url) AS video_url FROM desired d
      FULL JOIN bunny_caption_sync s ON s.video_url=d.video_url
      WHERE (s.next_attempt_at IS NULL OR s.next_attempt_at<=NOW())
        AND COALESCE(d.video_url,s.video_url) LIKE $1
      ORDER BY (s.request_version>s.completed_version) DESC NULLS FIRST,s.updated_at NULLS FIRST LIMIT 20`, [`https://player.mediadelivery.net/embed/${new BunnyStream().libraryId}/%`]);
    for (const row of rows) await syncBunnyCaptionVideo(row.video_url);
  } catch { console.warn("[Bunny subtitles] Sync will retry on the next pass."); }
  finally { running = false; }
}

export async function startBunnyCaptionWorker() {
  await pool.query(captionTableSql);
  await pool.query(`ALTER TABLE bunny_caption_sync
    ADD COLUMN IF NOT EXISTS request_version integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS completed_version integer NOT NULL DEFAULT 0`);
  const timer = setInterval(() => void wakeBunnyCaptionWorker(), 30_000);
  timer.unref();
  void wakeBunnyCaptionWorker();
}

export function registerBunnyCaptionRoutes(app: Express, requireAdmin: RequestHandler, deps: {
  database?: Pick<typeof pool, "query">;
  sync?: typeof syncBunnyCaptionVideo;
  library?: () => string | null;
} = {}) {
  const database = deps.database || pool;
  for (const [path, table] of [["lessons", "course_lessons"], ["training-replays", "training_replays"]] as const) {
    const handler: RequestHandler = async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        const row = (await database.query(`SELECT video_url FROM ${table} WHERE id=$1`, [req.params.id])).rows[0];
        if (!row) return void res.status(404).json({ message: "Training not found." });
        const ref = parseBunnyVideoUrl(row.video_url);
        if (!ref) return void res.json({ status: "unavailable" });
        const library = deps.library ? deps.library() : bunnyConfiguration().configured ? new BunnyStream().libraryId : null;
        if (!library || ref.libraryId !== library) return void res.status(409).json({ message: "Connect this video's Bunny library before syncing subtitles." });
        const url = bunnyEmbedUrl(ref.libraryId, ref.videoId);
        if (req.method !== "GET") await (deps.sync || syncBunnyCaptionVideo)(url, true, { remove: req.method === "DELETE" });
        const state = (await database.query("SELECT * FROM bunny_caption_sync WHERE video_url=$1", [url])).rows[0];
        const sources: Source[] = (await database.query(`SELECT * FROM (${sourcesSql}) sources WHERE video_url=$1`, [url])).rows;
        let current = false;
        try { current = state?.request_version === state?.completed_version && state?.fingerprint === (state?.suppressed ? "disabled" : captionSourceFingerprint(sources)); } catch { /* Worker reports conflicting saved transcripts. */ }
        const status = state?.error ? "failed" : current ? !state.suppressed && sources[0]?.transcript_cues?.length ? "synced" : "removed" : "pending";
        res.status(req.method !== "GET" && status === "pending" ? 202 : 200).json({ status, message: state?.error || null });
      } catch { res.status(503).json({ message: "Subtitle sync is temporarily unavailable." }); }
    };
    app.get(`/api/admin/${path}/:id/bunny-captions`, requireAdmin, handler);
    app.post(`/api/admin/${path}/:id/bunny-captions`, requireAdmin, handler);
    app.delete(`/api/admin/${path}/:id/bunny-captions`, requireAdmin, handler);
  }
}
