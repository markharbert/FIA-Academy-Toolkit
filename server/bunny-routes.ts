import type { Express, RequestHandler, Request, Response } from "express";
import { z } from "zod";
import { BunnyError, BunnyStream, bunnyConfiguration, requireConfiguredBunnyReference } from "./bunny";
import { archiveReplayBunnyVideo } from "./bunny-replay-archive";
import { BunnyReviewRequired, prepareBunnyUpload, renewBunnyUpload, syncBunnyCatalog } from "./bunny-upload-dedup";
import { wakeBunnyFingerprintWorker } from "./bunny-fingerprint-worker";
import { withBunnyAttachmentLock } from "./bunny-attachment-lock";
import { pool } from "./db";

const guid = z.string().uuid();
const pageQuery = z.coerce.number().int().min(1).max(10000).default(1);
const uploadSchema = z.object({
  title: z.string().trim().min(1).max(500),
  collectionId: guid.optional(),
  filetype: z.string().max(150),
  size: z.number().int().positive().max(20 * 1024 ** 3, "Videos must be 20 GB or smaller."),
  sha256: z.string({ required_error: "Refresh the page to check this file for duplicates before uploading." }).regex(/^[a-f0-9]{64}$/),
  owner: z.string().uuid(),
  reviewedVideoIds: z.array(guid).max(500).optional(),
}).strict();

type Replay = { id: string; videoUrl: string | null };
type Dependencies = {
  requireAdmin: RequestHandler;
  getReplay: (id: string) => Promise<Replay | undefined>;
  getPublishedReplay: (slug: string) => Promise<Replay | undefined>;
  client?: () => BunnyStream;
  detachArchivedReplay?: (id: string, expectedUrl: string) => Promise<Replay | undefined>;
  archiveReplay?: (id: string, expectedUrl: string) => Promise<unknown>;
};

export function registerBunnyRoutes(app: Express, deps: Dependencies) {
  const client = deps.client || (() => new BunnyStream());
  const route = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    void fn(req, res).catch((error) => {
      if (error instanceof BunnyReviewRequired) return res.status(409).json({
        code: "BUNNY_REVIEW_REQUIRED", message: error.message, videos: error.videos, total: error.total,
      });
      if (error instanceof z.ZodError) return res.status(400).json({ message: error.errors[0]?.message || "Invalid request." });
      res.status(error instanceof BunnyError ? error.status : 502).json({
        message: error instanceof BunnyError ? error.message : "Bunny Stream could not complete this request. Please retry.",
      });
    });
  };
  app.get("/api/admin/bunny/config", deps.requireAdmin, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(bunnyConfiguration());
  });
  app.get("/api/admin/bunny/collections", deps.requireAdmin, route(async (req, res) => {
    const result = await client().collections(pageQuery.parse(req.query.page));
    res.json({ ...result, items: result.items.filter(item => item.name.trim().toLowerCase() !== "deleted") });
  }));
  app.post("/api/admin/bunny/collections", deps.requireAdmin, route(async (req, res) => {
    const { name } = z.object({ name: z.string().trim().min(1).max(200) }).strict().parse(req.body);
    if (name.toLowerCase() === "deleted") throw new BunnyError("Deleted is reserved for archived recordings. Choose another collection name.", 400);
    res.status(201).json(await client().createCollection(name));
  }));
  app.get("/api/admin/bunny/videos", deps.requireAdmin, route(async (req, res) => {
    const query = z.object({ page: pageQuery, collection: guid.optional(), search: z.string().trim().max(250).optional() }).parse(req.query);
    const bunny = client();
    const [result, deleted] = await Promise.all([bunny.videos(query.page, query.collection, query.search), bunny.deletedCollection()]);
    res.json({ ...result, items: result.items.filter(item => !deleted || item.collectionId !== deleted.guid) });
  }));
  app.get("/api/admin/bunny/videos/:videoId", deps.requireAdmin, route(async (req, res) => {
    const bunny = client();
    const video = await bunny.video(guid.parse(req.params.videoId));
    const deleted = await bunny.deletedCollection();
    if (deleted && video.collectionId === deleted.guid) throw new BunnyError("This recording is in Deleted. Choose or upload a replacement.", 409);
    res.json(video);
  }));
  app.get("/api/admin/bunny/videos/:videoId/playback", deps.requireAdmin, route(async (req, res) => {
    const id = guid.parse(req.params.videoId);
    const bunny = client();
    const video = await bunny.rawVideo(id);
    if (video.status !== 4) return res.status(409).json({ message: "Bunny is still processing this video." });
    res.json(bunny.playback(id));
  }));
  app.post("/api/admin/training-replays/:id/bunny-upload", deps.requireAdmin, route(async (req, res) => {
    const body = uploadSchema.parse(req.body);
    if (!await deps.getReplay(req.params.id)) return res.status(404).json({ message: "Replay not found. Save the replay before uploading." });
    // The signed claim prevents resuming somebody else's upload or a different replay.
    res.status(201).json(await prepareBunnyUpload(req.session.userId!, req.params.id, body, client()));
  }));
  app.post("/api/admin/training-replays/:id/bunny-upload/:videoId/lease", deps.requireAdmin, route(async (req, res) => {
    const body = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), owner: guid, uploadUrl: z.string().url().max(2000).optional() }).strict().parse(req.body);
    await renewBunnyUpload(client().libraryId, guid.parse(req.params.videoId), body.sha256, body.owner, body.uploadUrl);
    res.json({ ok: true });
  }));
  app.get("/api/admin/bunny/duplicate-checks", deps.requireAdmin, route(async (_req, res) => {
    const library = client().libraryId;
    const counts = await pool.query(`SELECT status,count(*)::int AS count FROM bunny_video_fingerprints WHERE library_id=$1 GROUP BY status`, [library]);
    const review = await pool.query(`SELECT video_id AS id,title,status,error,bytes_read AS "bytesRead",byte_size AS "byteSize"
      FROM bunny_video_fingerprints WHERE library_id=$1 AND status IN ('unavailable','failed','processing') ORDER BY title LIMIT 200`, [library]);
    const duplicates = await pool.query(`SELECT count(*)::int AS copies,jsonb_agg(jsonb_build_object('id',video_id,'title',title) ORDER BY video_id) AS videos FROM bunny_video_fingerprints
      WHERE library_id=$1 AND status<>'missing' AND sha256 IS NOT NULL GROUP BY sha256 HAVING count(*)>1 LIMIT 100`, [library]);
    void wakeBunnyFingerprintWorker();
    res.json({ counts: Object.fromEntries(counts.rows.map(row => [row.status, row.count])), review: review.rows, duplicates: duplicates.rows });
  }));
  app.post("/api/admin/bunny/duplicate-checks/scan", deps.requireAdmin, route(async (req, res) => {
    z.object({ confirmation: z.literal("scan") }).strict().parse(req.body);
    const result = await withBunnyAttachmentLock(async () => {
      const bunny = client();
      const catalog = await bunny.catalog();
      await syncBunnyCatalog(bunny, catalog);
      const queued = await pool.query(`UPDATE bunny_video_fingerprints SET status='queued',error=NULL,updated_at=now()
        WHERE library_id=$1 AND sha256 IS NULL AND status IN ('unverified','unavailable','failed')`, [bunny.libraryId]);
      return { queued: queued.rowCount, total: catalog.length };
    });
    void wakeBunnyFingerprintWorker();
    res.status(202).json(result);
  }));
  app.post("/api/admin/bunny/duplicate-checks/pause", deps.requireAdmin, route(async (_req, res) => {
    await pool.query(`UPDATE bunny_video_fingerprints SET status='unverified',lease=NULL,lease_until=NULL,updated_at=now()
      WHERE library_id=$1 AND status IN ('queued','processing')`, [client().libraryId]);
    res.json({ ok: true });
  }));
  app.post("/api/admin/training-replays/:id/bunny-archive", deps.requireAdmin, route(async (req, res) => {
    const body = z.object({ videoUrl: z.string().url().max(2000), confirmation: z.literal("move") }).strict().parse(req.body);
    if (deps.archiveReplay) return res.json(await deps.archiveReplay(req.params.id, body.videoUrl));
    if (!deps.detachArchivedReplay) throw new BunnyError("Video archiving is unavailable.", 503);
    res.json(await archiveReplayBunnyVideo(req.params.id, body.videoUrl, {
      getReplay: deps.getReplay, detach: deps.detachArchivedReplay, client,
    }));
  }));
  app.post("/api/admin/training-replays/:id/bunny-upload/:videoId/authorize", deps.requireAdmin, route(async (req, res) => {
    const { uploadToken } = z.object({ uploadToken: z.string().min(1).max(4000) }).strict().parse(req.body);
    const videoId = guid.parse(req.params.videoId);
    if (!await deps.getReplay(req.params.id)) return res.status(404).json({ message: "Replay not found." });
    res.json(await client().authorizeUpload(req.session.userId!, req.params.id, videoId, uploadToken));
  }));
  // Keep the same access policy as replay details/transcripts. No public signing endpoint.
  app.get("/api/training/replays/:slug/bunny-playback", deps.requireAdmin, route(async (req, res) => {
    const replay = await deps.getPublishedReplay(req.params.slug);
    if (!replay?.videoUrl) return res.status(404).json({ message: "Replay video not found." });
    const { bunny, videoId } = requireConfiguredBunnyReference(replay.videoUrl);
    res.json(bunny.playback(videoId));
  }));
}
