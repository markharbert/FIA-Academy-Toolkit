import { BunnyError, BunnyStream, type BunnyRawVideo } from "./bunny";
import { pool } from "./db";
import { withBunnyAttachmentLock } from "./bunny-attachment-lock";
import type { PoolClient } from "pg";
type Connection = Pick<PoolClient, "query">;

export const fingerprintTag = (video: BunnyRawVideo) => {
  const value = video.metaTags?.find(tag => tag.property === "fia_file_sha256")?.value;
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
};
export const uploadMarker = (sha: string) => `FIA file upload ${sha}`;
export class BunnyReviewRequired extends BunnyError {
  constructor(public videos: Array<{ id: string; title: string }>, public total: number) {
    super("Some existing recordings have no verifiable original-file fingerprint. Run the existing-video scan or review these recordings before continuing.", 409);
  }
}

export async function syncBunnyCatalog(bunny: BunnyStream, catalog: BunnyRawVideo[], connection: Connection = pool) {
  // One parameterized statement; preserve completed fingerprints and in-progress checkpoints.
  const values = catalog.map(video => ({ id: video.guid, title: video.title, sha: fingerprintTag(video) }));
  await connection.query(`INSERT INTO bunny_video_fingerprints(library_id,video_id,title,sha256,status)
    SELECT $1,item->>'id',item->>'title',item->>'sha',
      CASE WHEN item->>'sha' IS NOT NULL THEN 'verified' ELSE 'unverified' END
    FROM jsonb_array_elements($2::jsonb) item
    ON CONFLICT(library_id,video_id) DO UPDATE SET title=excluded.title,
      sha256=coalesce(bunny_video_fingerprints.sha256,excluded.sha256),
      status=CASE WHEN bunny_video_fingerprints.sha256 IS NOT NULL OR excluded.sha256 IS NOT NULL THEN 'verified'
        WHEN bunny_video_fingerprints.status='missing' THEN 'unverified' ELSE bunny_video_fingerprints.status END,
      updated_at=now()`, [bunny.libraryId, JSON.stringify(values)]);
  await connection.query(`UPDATE bunny_video_fingerprints SET status='missing',lease=NULL,lease_until=NULL
    WHERE library_id=$1 AND NOT(video_id=ANY($2::text[]))`, [bunny.libraryId, catalog.map(v => v.guid)]);
}

type UploadInput = { title: string; collectionId?: string; size: number; sha256: string; owner: string; reviewedVideoIds?: string[] };
export async function prepareBunnyUpload(actor: string, replay: string, body: UploadInput, bunny = new BunnyStream(), connection: Connection = pool) {
  return withBunnyAttachmentLock(async () => {
    const catalog = await bunny.catalog(); // Failure is not interpreted as an empty library.
    await syncBunnyCatalog(bunny, catalog, connection);
    const reservation = (await connection.query(`SELECT *,lease_until>now() AS busy FROM bunny_upload_reservations
      WHERE library_id=$1 AND sha256=$2`, [bunny.libraryId, body.sha256])).rows[0];
    if (reservation && Number(reservation.byte_size) !== body.size) throw new BunnyError("The file fingerprint and size disagree. Select the file again.", 409);
    const matches = (await connection.query(`SELECT video_id FROM bunny_video_fingerprints
      WHERE library_id=$1 AND sha256=$2 AND status<>'missing' ORDER BY video_id`, [bunny.libraryId, body.sha256])).rows;
    const videoId = reservation?.video_id || matches[0]?.video_id;
    let video = videoId ? catalog.find(item => item.guid === videoId) : catalog.find(item =>
      item.title === uploadMarker(body.sha256) || fingerprintTag(item) === body.sha256);
    if (videoId && !video) throw new BunnyError("The previously recorded Bunny video is missing. Review it in Bunny before creating another copy.", 409);
    if (!video && reservation && reservation.state !== "retryable") {
      throw new BunnyError("An earlier upload request has an uncertain result. No second video will be created. Retry to check whether it has appeared in Bunny.", 409);
    }
    const deleted = await bunny.deletedCollection();
    if (deleted && body.collectionId === deleted.guid) throw new BunnyError("Choose an active collection, not Deleted.", 409);
    if (video && deleted && video.collectionId === deleted.guid) throw new BunnyError("This exact file already exists in Deleted. Restore that recording in Bunny and choose it here instead of uploading a second copy.", 409);
    if (video && [5, 6].includes(video.status)) throw new BunnyError("This file already has a failed Bunny video. Review or retry that video in Bunny; a duplicate will not be created automatically.", 409);
    if (!video) {
      const unknown = (await connection.query(`SELECT video_id AS id,title FROM bunny_video_fingerprints
        WHERE library_id=$1 AND sha256 IS NULL AND status<>'missing' ORDER BY video_id`, [bunny.libraryId])).rows;
      const reviewed = new Set(body.reviewedVideoIds || []);
      if (unknown.some(item => !reviewed.has(item.id))) throw new BunnyReviewRequired(unknown.slice(0, 500), unknown.length);
      await connection.query(`INSERT INTO bunny_upload_reservations(library_id,sha256,byte_size,owner,state,lease_until)
        VALUES($1,$2,$3,$4,'creating',now()+interval '3 minutes')
        ON CONFLICT(library_id,sha256) DO UPDATE SET state='creating',owner=excluded.owner,
          lease_until=excluded.lease_until,updated_at=now()`, [bunny.libraryId, body.sha256, body.size, body.owner]);
      try {
        const credentials = await bunny.createUpload(actor, replay, uploadMarker(body.sha256), body.collectionId);
        // Commit the identity BEFORE any follow-up request or sending credentials to a browser.
        await connection.query(`UPDATE bunny_upload_reservations SET video_id=$3,state='resolved',updated_at=now()
          WHERE library_id=$1 AND sha256=$2`, [bunny.libraryId, body.sha256, credentials.videoId]);
        video = await bunny.rawVideo(credentials.videoId);
      } catch (error) {
        // Only an explicit upstream access refusal is known not to have created a video.
        if (error instanceof BunnyError && [401, 403].includes(error.upstreamStatus || 0)) {
          await connection.query(`UPDATE bunny_upload_reservations SET state='retryable'
            WHERE library_id=$1 AND sha256=$2 AND video_id IS NULL`, [bunny.libraryId, body.sha256]);
        }
        throw new BunnyError("Could not finish preparing this upload. Its reservation was saved; retry will reconcile the same video rather than create another.");
      }
    }
    await bunny.stampFingerprint(video, body.sha256);
    if (video.title === uploadMarker(body.sha256)) await bunny.renameVideo(video.guid, body.title);
    await connection.query(`INSERT INTO bunny_video_fingerprints(library_id,video_id,title,sha256,byte_size,status)
      VALUES($1,$2,$3,$4,$5,'verified') ON CONFLICT(library_id,video_id) DO UPDATE SET
      sha256=excluded.sha256,byte_size=excluded.byte_size,status='verified',error=NULL,updated_at=now()`,
      [bunny.libraryId, video.guid, video.title === uploadMarker(body.sha256) ? body.title : video.title, body.sha256, body.size]);
    if (video.status === 4) return { kind: "existing" as const, video: bunny.publicVideo(video) };
    if (video.status !== 0) return { kind: "processing" as const, video: bunny.publicVideo(video) };
    if (reservation?.busy && reservation.owner !== body.owner) throw new BunnyError("This file is already uploading in another browser. Wait for it to finish or pause there before resuming here.", 409);
    await connection.query(`INSERT INTO bunny_upload_reservations(library_id,sha256,byte_size,video_id,owner,state,lease_until)
      VALUES($1,$2,$3,$4,$5,'resolved',now()+interval '3 minutes')
      ON CONFLICT(library_id,sha256) DO UPDATE SET video_id=excluded.video_id,state='resolved',
        owner=excluded.owner,lease_until=excluded.lease_until,updated_at=now()`,
      [bunny.libraryId, body.sha256, body.size, video.guid, body.owner]);
    return { kind: "upload" as const, ...bunny.uploadCredentials(actor, replay, video.guid),
      uploadUrl: reservation?.upload_url || undefined };
  });
}

export async function renewBunnyUpload(library: string, videoId: string, sha: string, owner: string, uploadUrl?: string, connection: Connection = pool) {
  if (uploadUrl) {
    const url = new URL(uploadUrl);
    if (url.origin !== "https://video.bunnycdn.com" || !url.pathname.startsWith("/tusupload/") || url.search || url.hash || url.username || url.password) throw new BunnyError("Invalid Bunny resume address.", 400);
  }
  const result = await connection.query(`UPDATE bunny_upload_reservations SET lease_until=now()+interval '3 minutes',
    upload_url=coalesce($5,upload_url),updated_at=now()
    WHERE library_id=$1 AND video_id=$2 AND sha256=$3 AND owner=$4 RETURNING video_id`, [library, videoId, sha, owner, uploadUrl || null]);
  if (!result.rowCount) throw new BunnyError("This upload is being handled elsewhere. Recheck the file before resuming.", 409);
}
