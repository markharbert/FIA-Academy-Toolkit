import { BunnyError, BunnyStream } from "./bunny";
import { extractVimeoVideoId } from "./vimeo";
import { withCourseMigrationLock } from "./course-bunny-repository";
import type { PoolClient } from "pg";

/** Keep new lesson sources private until the verified Bunny replacement is ready. */
export async function enqueueImportedCourseVideo(courseId: string, lessonId: string, sourceUrl: string, publishWhenReady = false, lockedClient?: PoolClient) {
  if (!extractVimeoVideoId(sourceUrl)) throw new BunnyError("A downloadable Vimeo source is required.", 400);
  const bunny = new BunnyStream();
  const enqueue = (client: PoolClient) => enqueueCourseVideoUsingClient(client, bunny.libraryId, courseId, lessonId, sourceUrl, publishWhenReady);
  const result = lockedClient ? await enqueue(lockedClient) : await withCourseMigrationLock(courseId, enqueue);
  if (result === null) throw new BunnyError("This course is processing another video. Retry the import in a moment; existing imports are safe.", 409);
  return result;
}

export async function enqueueCourseVideoUsingClient(client: PoolClient, libraryId: string, courseId: string, lessonId: string, sourceUrl: string, publishWhenReady = false) {
    if (!extractVimeoVideoId(sourceUrl)) throw new BunnyError("A downloadable Vimeo source is required.", 400);
    await client.query("BEGIN");
    try {
      const { rows } = await client.query("SELECT title,video_url FROM course_lessons WHERE id=$1 AND course_id=$2 FOR UPDATE", [lessonId, courseId]);
      if (!rows[0]) throw new BunnyError("Imported lesson not found.", 404);
      const lesson = rows[0];
      // Re-importing cannot replace an already attached Bunny or admin video.
      if (lesson.video_url && !extractVimeoVideoId(lesson.video_url)) {
        await client.query("COMMIT");
        return false;
      }
      const source = lesson.video_url || sourceUrl;
      const previous = await client.query("SELECT * FROM course_video_migrations WHERE lesson_id=$1", [lessonId]);
      const job = previous.rows[0];
      if (job && (job.source_url !== source || job.library_id !== libraryId)) {
        throw new BunnyError("This lesson has a different video transfer on record. Review its source before importing again.", 409);
      }
      if (!job) {
        await client.query(`INSERT INTO course_video_migrations
          (lesson_id,course_id,source_url,library_id,transfer_title,source_only,publish_when_ready,transcript_status)
          VALUES($1,$2,$3,$4,$5,$6,$7,'pending')`,
        [lessonId, courseId, source, libraryId, `${lesson.title.slice(0, 130)} [FIA ${lessonId}]`, !lesson.video_url, publishWhenReady]);
      } else {
        // Never reset a requested (possibly accepted) import to pending.
        await client.query(`UPDATE course_video_migrations SET source_only=$2,
          status=CASE WHEN status IN ('failed','conflict','restored','completed')
            THEN CASE WHEN bunny_id IS NULL THEN 'pending' ELSE 'processing' END ELSE status END,
          error=NULL,updated_at=NOW() WHERE lesson_id=$1`, [lessonId, !lesson.video_url]);
      }
      // New imports remain video-less until ready. An already-live legacy lesson
      // keeps playing its existing source during transfer, never as the final result.
      await client.query("COMMIT");
      return true;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
}

export async function assertCourseVideosReady(courseId: string) {
  const result = await withCourseMigrationLock(courseId, async client => {
    await assertCourseVideoJobsReady(client, courseId);
    return true;
  });
  if (result === null) throw new BunnyError("This course is processing videos. Please retry publishing in a moment.", 409);
}

export async function assertCourseVideoJobsReady(client: PoolClient, courseId: string) {
  const { rows } = await client.query(`SELECT count(*)::int AS unfinished FROM course_video_migrations
    WHERE course_id=$1 AND status<>'completed'`, [courseId]);
  if (rows[0].unfinished) throw new BunnyError("This course still has unfinished Bunny video imports. Wait for processing or retry failed videos before publishing.", 409);
}
