import { BunnyError, BunnyStream } from "./bunny";
import { parseBunnyVideoUrl } from "../shared/bunny-video";
import { pool } from "./db";
import { withBunnyAttachmentLock } from "./bunny-attachment-lock";
import type { PoolClient } from "pg";

type Replay = { id: string; videoUrl: string | null };
type Dependencies<T extends Replay> = {
  getReplay: (id: string) => Promise<T | undefined>;
  detach: (id: string, expectedUrl: string) => Promise<T | undefined>;
  references?: (replayId: string, libraryId: string, videoId: string) => Promise<boolean>;
  client?: () => Pick<BunnyStream, "libraryId" | "rawVideo" | "deletedCollection" | "moveVideo">;
  lock?: typeof withBunnyAttachmentLock;
};

export async function hasOtherBunnyReferences(replayId: string, libraryId: string, videoId: string, connection: Pick<PoolClient, "query"> = pool) {
  const { rows } = await connection.query<{ video_url: string }>(`
    SELECT video_url FROM training_replays WHERE id<>$1 AND video_url ILIKE $2
    UNION ALL SELECT video_url FROM course_lessons WHERE video_url ILIKE $2
  `, [replayId, `%${videoId}%`]);
  if (rows.some(row => {
    const ref = parseBunnyVideoUrl(row.video_url);
    return ref?.libraryId === libraryId && ref.videoId === videoId;
  })) return true;
  const active = await connection.query(`SELECT 1 FROM course_video_migrations
    WHERE library_id=$1 AND bunny_id=$2 AND status IN ('pending','requested','processing') LIMIT 1`, [libraryId, videoId]);
  return active.rowCount !== 0;
}

export async function archiveReplayBunnyVideo<T extends Replay>(replayId: string, expectedUrl: string, deps: Dependencies<T>) {
  return (deps.lock || withBunnyAttachmentLock)(async () => {
    const replay = await deps.getReplay(replayId);
    if (!replay) throw new BunnyError("Replay not found.", 404);
    if (replay.videoUrl !== expectedUrl) throw new BunnyError("The attached video changed. Refresh before moving it.", 409);
    const ref = parseBunnyVideoUrl(expectedUrl);
    const bunny = deps.client ? deps.client() : new BunnyStream();
    if (!ref || ref.libraryId !== bunny.libraryId) throw new BunnyError("Choose a video from the configured Bunny library first.", 409);
    if (await (deps.references || hasOtherBunnyReferences)(replayId, ref.libraryId, ref.videoId)) {
      throw new BunnyError("Another replay, course lesson, or active import uses this video. Replace this replay's link without moving the shared recording.", 409);
    }
    const video = await bunny.rawVideo(ref.videoId);
    const folder = await bunny.deletedCollection(true);
    if (!folder) throw new BunnyError("Bunny could not create the Deleted collection.");
    if (video.collectionId !== folder.guid) await bunny.moveVideo(ref.videoId, folder.guid);
    let saved: T | undefined;
    try { saved = await deps.detach(replayId, expectedUrl); }
    catch { throw new BunnyError("The recording is in Bunny's Deleted collection, but the replay could not be cleared. Refresh and retry to finish. The recording was not permanently deleted."); }
    if (!saved) throw new BunnyError("The video was moved to Deleted, but the replay changed before it could be cleared. Refresh and review the replay.", 409);
    return { replay: saved, collectionName: "Deleted" };
  });
}
