import { BunnyStream, BunnyError } from "./bunny";
import { bunnyEmbedUrl } from "../shared/bunny-video";
import { extractVimeoVideoId, getVimeoVideoDownload } from "./vimeo";

export type MigrationJob = {
  sourceOnly?: boolean;
  publishWhenReady?: boolean;
  lessonId: string; courseId: string; sourceUrl: string; libraryId: string;
  collectionId: string | null; bunnyId: string | null; transferTitle: string;
  status: string; error: string | null; progress: number;
};
type Dependencies = {
  bunny: Pick<BunnyStream, "libraryId" | "collections" | "createCollection" | "renameCollection" | "findVideo" | "fetchFromUrl" | "video" | "playData" | "syncChapters" | "renameVideo">;
  courseTitle: string;
  lessonTitle: string;
  courseCollectionId?: string;
  save: (patch: Partial<MigrationJob>) => Promise<void>;
  apply: (url: string) => Promise<boolean>;
  chapters: Array<{ startSeconds: number; title: string }>;
  download?: typeof getVimeoVideoDownload;
};

export function courseBunnyVideoTitle(courseTitle: string, lessonTitle: string) {
  return `${courseTitle.trim()} — ${lessonTitle.trim()}`.slice(0, 255);
}

export async function advanceCourseVideoMigration(job: MigrationJob, deps: Dependencies) {
  const { bunny, save } = deps;
  if (bunny.libraryId !== job.libraryId) throw new BunnyError("This transfer belongs to a different Bunny library.", 409);
  const savePatch = async (patch: Partial<MigrationJob>) => { await save(patch); Object.assign(job, patch); };
  try {
    if (!job.collectionId) {
      // Identity comes from stored IDs, not a mutable display name. Only the
      // old, course-ID-bearing name is safe to discover without a stored ID.
      const legacyName = `${deps.courseTitle.slice(0, 140)} [FIA ${job.courseId}]`;
      let found = deps.courseCollectionId ? { guid: deps.courseCollectionId } : undefined;
      if (!found) {
        for (let page = 1; page <= 100; page++) {
          const result = await bunny.collections(page);
          found = result.items.find(item => item.name === legacyName);
          if (found || !result.hasMore) break;
          if (page === 100) throw new BunnyError("Could not safely locate the course collection.");
        }
      }
      const collection = found || await bunny.createCollection(deps.courseTitle);
      if (found) await bunny.renameCollection(collection.guid, deps.courseTitle);
      await savePatch({ collectionId: collection.guid });
    }
    if (!job.bunnyId) {
      const existing = await bunny.findVideo(job.transferTitle, job.collectionId!);
      if (existing) {
        await savePatch({ bunnyId: existing.guid, status: "processing", error: null });
      } else if (job.status === "pending") {
        const id = extractVimeoVideoId(job.sourceUrl);
        if (!id) throw new BunnyError("The original lesson is not a supported Vimeo URL.", 400);
        const source = await (deps.download || getVimeoVideoDownload)(id, "highest");
        // Persist BEFORE requesting import. A timeout/restart must never submit a duplicate.
        await savePatch({ status: "requested", error: null });
        try {
          await bunny.fetchFromUrl(source.link, job.transferTitle, job.collectionId!);
        } catch {
          await savePatch({ error: "Could not confirm Bunny accepted the transfer. Checking for its existing copy; no duplicate will be submitted." });
        }
        return;
      } else {
        await savePatch({ error: "Waiting for Bunny to list the requested transfer. If it never appears, contact an admin; do not start another copy." });
        return;
      }
    }
    const video = await bunny.video(job.bunnyId!);
    if ([5, 6].includes(video.status)) throw new BunnyError("Bunny reported a failed transfer or encoding. Review this video in Bunny, then retry here.");
    if (video.status !== 4) {
      await savePatch({ status: "processing", progress: video.encodeProgress || 0, error: null });
      return;
    }
    // Status alone is insufficient: check that Bunny actually exposes playable data.
    const playback = await bunny.playData(job.bunnyId!);
    if (!playback.videoPlaylistUrl && !playback.originalUrl) throw new BunnyError("Bunny reports ready but has not provided a playback source. Retry once it is available.");
    // Keep the unique import marker until the Bunny ID is durably known, so
    // interrupted imports can still be reconciled without creating duplicates.
    // Only Bunny's display title changes; Toolkit course/lesson titles do not.
    const title = courseBunnyVideoTitle(deps.courseTitle, deps.lessonTitle);
    if (video.title !== title) await bunny.renameVideo(job.bunnyId!, title);
    if (deps.chapters.length) await bunny.syncChapters(job.bunnyId!, deps.chapters);
    const applied = await deps.apply(bunnyEmbedUrl(job.libraryId, job.bunnyId!));
    await savePatch({
      status: applied ? "completed" : "conflict",
      progress: 100,
      error: applied ? null : "The lesson video changed while this transfer was running. Its newer video was not replaced.",
    });
  } catch (error) {
    await savePatch({ status: job.status === "requested" ? "requested" : "failed", error: error instanceof BunnyError ? error.message : "Could not copy this video. Check Vimeo download permissions and retry." });
  }
}
