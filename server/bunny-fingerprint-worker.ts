import { randomUUID } from "node:crypto";
import { createSHA256 } from "hash-wasm";
import { BunnyStream, BunnyError } from "./bunny";
import { bunnyEmbedUrl } from "../shared/bunny-video";
import { pool } from "./db";

const LIMIT = 20 * 1024 ** 3;
export function validateBunnyOriginalUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
    ![".b-cdn.net", ".bunnycdn.com"].some(suffix => url.hostname.endsWith(suffix))) {
    throw new BunnyError("The original uses an unsupported download host; it was not fingerprinted.", 422);
  }
  return url;
}

export async function hashBunnyOriginal(input: {
  url: string; referer: string; bytes: number; state?: string | null; etag?: string | null;
  checkpoint: (bytes: number, state: string, etag: string | null, total: number | null) => Promise<void>;
  signal?: AbortSignal;
}, fetcher: typeof fetch = fetch) {
  const url = validateBunnyOriginalUrl(input.url);
  const hash = await createSHA256();
  let offset = input.state && input.etag ? input.bytes : 0;
  if (offset) {
    try { hash.load(Buffer.from(input.state!, "base64")); }
    catch { offset = 0; hash.init(); }
  }
  const headers: Record<string, string> = { Referer: input.referer, "Accept-Encoding": "identity" };
  if (offset) { headers.Range = `bytes=${offset}-`; headers["If-Range"] = input.etag!; }
  const timeout = AbortSignal.timeout(30 * 60_000);
  const response = await fetcher(url, { headers, redirect: "error", signal: input.signal ? AbortSignal.any([timeout, input.signal]) : timeout });
  if (!response.ok || !response.body) throw new BunnyError("Bunny's retained original could not be read. No fingerprint was assumed.", response.status === 404 ? 422 : 502);
  if (offset && response.status === 200) { offset = 0; hash.init(); }
  const range = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (response.status === 206 && (!range || Number(range[1]) !== offset)) { await response.body.cancel(); throw new BunnyError("Bunny returned an inconsistent original-file range."); }
  const tag = response.headers.get("etag");
  const etag = tag?.startsWith('"') ? tag : null;
  if (offset && etag !== input.etag) {
    await response.body.cancel();
    return hashBunnyOriginal({ ...input, bytes: 0, state: null, etag: null }, fetcher);
  }
  const length = response.headers.get("content-length");
  const total = range ? Number(range[3]) : length ? Number(length) : null;
  if (total && total > LIMIT) { await response.body.cancel(); throw new BunnyError("This original exceeds the site's 20 GiB upload limit and was not downloaded.", 422); }
  const reader = response.body.getReader();
  let bytes = offset, last = bytes;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > LIMIT) throw new BunnyError("The original exceeds the site's upload limit.", 422);
      hash.update(value);
      if (bytes - last >= 64 * 1024 ** 2) {
        await input.checkpoint(bytes, Buffer.from(hash.save()).toString("base64"), etag, total);
        last = bytes;
      }
    }
  } finally { await reader.cancel().catch(() => undefined); }
  if (!bytes || (total !== null && bytes !== total)) throw new BunnyError("The original download was incomplete. A fingerprint was not saved.");
  return { sha256: hash.digest("hex"), bytes };
}

let running = false;
export async function wakeBunnyFingerprintWorker() {
  if (running) return;
  running = true;
  try {
    while (true) {
      const lease = randomUUID();
      const bunny = new BunnyStream();
      const { rows } = await pool.query(`UPDATE bunny_video_fingerprints SET status='processing',lease=$2,
        lease_until=now()+interval '3 minutes',updated_at=now()
        WHERE (library_id,video_id)=(SELECT library_id,video_id FROM bunny_video_fingerprints
          WHERE library_id=$1 AND (status='queued' OR (status='processing' AND lease_until<now()))
          ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [bunny.libraryId, lease]);
      const row = rows[0];
      if (!row) break;
      const controller = new AbortController();
      const heartbeat = setInterval(() => {
        void pool.query("UPDATE bunny_video_fingerprints SET lease_until=now()+interval '3 minutes' WHERE library_id=$1 AND video_id=$2 AND lease=$3",
          [bunny.libraryId, row.video_id, lease]).then(result => { if (!result.rowCount) controller.abort(); }).catch(() => controller.abort());
      }, 30_000);
      heartbeat.unref();
      try {
        const video = await bunny.rawVideo(row.video_id);
        if (video.status !== 4) throw new BunnyError("This video is not ready in Bunny. Retry its scan after processing finishes.", 422);
        const data = await bunny.playData(row.video_id);
        if (!data.originalUrl || data.enableDRM) throw new BunnyError("Bunny does not expose a retained, readable original. This recording needs manual review.", 422);
        const result = await hashBunnyOriginal({
          url: data.originalUrl, referer: bunnyEmbedUrl(bunny.libraryId, row.video_id),
          bytes: Number(row.bytes_read), state: row.hash_state, etag: row.etag,
          signal: controller.signal,
          checkpoint: async (bytes, state, etag, total) => {
            const update = await pool.query(`UPDATE bunny_video_fingerprints SET bytes_read=$4,hash_state=$5,
              etag=$6,byte_size=$7,updated_at=now() WHERE library_id=$1 AND video_id=$2 AND lease=$3`,
              [bunny.libraryId, row.video_id, lease, bytes, state, etag, total]);
            if (!update.rowCount) throw new BunnyError("The scan lease changed. This worker stopped without saving a fingerprint.");
          },
        });
        const owned = await pool.query("SELECT 1 FROM bunny_video_fingerprints WHERE library_id=$1 AND video_id=$2 AND lease=$3", [bunny.libraryId, row.video_id, lease]);
        if (!owned.rowCount) continue;
        await bunny.stampFingerprint(video, result.sha256);
        await pool.query(`UPDATE bunny_video_fingerprints SET sha256=$4,byte_size=$5,bytes_read=$5,
          status='verified',error=NULL,hash_state=NULL,etag=NULL,lease=NULL,lease_until=NULL,updated_at=now()
          WHERE library_id=$1 AND video_id=$2 AND lease=$3`, [bunny.libraryId, row.video_id, lease, result.sha256, result.bytes]);
      } catch (error) {
        const unavailable = error instanceof BunnyError && error.status === 422;
        await pool.query(`UPDATE bunny_video_fingerprints SET status=$4,error=$5,lease=NULL,lease_until=NULL,updated_at=now()
          WHERE library_id=$1 AND video_id=$2 AND lease=$3`, [bunny.libraryId, row.video_id, lease,
          unavailable ? "unavailable" : "failed",
          error instanceof BunnyError ? error.message : "The original-file scan stopped. Retry to continue from its saved checkpoint where supported."]);
      } finally { clearInterval(heartbeat); }
    }
  } catch (error) {
    if (!(error instanceof BunnyError && error.status === 503)) console.warn("[Bunny file scan] Could not poll the scan queue.");
  } finally { running = false; }
}

export function startBunnyFingerprintWorker() {
  const interval = setInterval(() => void wakeBunnyFingerprintWorker(), 30_000);
  interval.unref();
  void wakeBunnyFingerprintWorker();
}
