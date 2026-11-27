import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { pool } from "./db";
import { BunnyStream, BunnyError, bunnyConfiguration, requireConfiguredBunnyReference } from "./bunny";
import { extractVimeoVideoId } from "./vimeo";
import { bunnyEmbedUrl } from "../shared/bunny-video";
import { advanceCourseVideoMigration } from "./course-bunny-migration";
import { ensureCourseBunnyMigrations, mapMigration, saveMigration, withCourseMigrationLock } from "./course-bunny-repository";

export async function courseMigrationSummary(courseId: string) {
  await ensureCourseBunnyMigrations();
  const course = await pool.query("SELECT id FROM courses WHERE id=$1", [courseId]);
  if (!course.rows.length) throw new BunnyError("Course not found.", 404);
  const result = await pool.query(`SELECT l.id,l.title,l.video_url,m.source_url,m.library_id,m.bunny_id,m.status,m.error,m.progress
    FROM course_lessons l LEFT JOIN course_video_migrations m ON m.lesson_id=l.id
    JOIN course_modules cm ON cm.id=l.module_id
    WHERE l.course_id=$1 ORDER BY cm.sort_order,l.sort_order,l.id`, [courseId]);
  return {
    configured: bunnyConfiguration().configured,
    lessons: result.rows.map(row => ({
      lessonId: row.id, title: row.title, videoUrl: row.video_url,
      status: row.status || (extractVimeoVideoId(row.video_url || "") ? "unmigrated" : "not_vimeo"),
      sourceUrl: row.source_url || undefined,
      bunnyUrl: row.bunny_id ? bunnyEmbedUrl(row.library_id, row.bunny_id) : undefined,
      error: row.error || undefined, progress: row.progress || 0,
    })),
  };
}

export function registerCourseBunnyRoutes(app: Express, requireAdmin: RequestHandler) {
  const base = "/api/admin/courses/:id/bunny-migration";
  const handler = (fn: (req: any, res: any) => Promise<unknown>): RequestHandler => (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    void fn(req, res).catch(error => {
      res.status(error instanceof z.ZodError ? 400 : error instanceof BunnyError ? error.status : 500)
        .json({ message: error instanceof BunnyError ? error.message : error instanceof z.ZodError ? "Invalid request." : "Course video migration could not be completed. Please retry." });
    });
  };
  app.get(base, requireAdmin, handler(async (req, res) => res.json(await courseMigrationSummary(req.params.id))));
  app.post(base, requireAdmin, handler(async (req, res) => {
    const { lessonId } = z.object({ lessonId: z.string().uuid().optional() }).strict().parse(req.body || {});
    const bunny = new BunnyStream();
    await withCourseMigrationLock(req.params.id, async client => {
      await courseMigrationSummary(req.params.id);
      const lessons = await client.query("SELECT id,title,video_url FROM course_lessons WHERE course_id=$1 AND ($2::text IS NULL OR id=$2)", [req.params.id, lessonId || null]);
      if (lessonId && !lessons.rows.length) throw new BunnyError("Lesson not found in this course.", 404);
      for (const lesson of lessons.rows) {
        if (!extractVimeoVideoId(lesson.video_url || "")) continue;
        await client.query(`INSERT INTO course_video_migrations(lesson_id,course_id,source_url,library_id,transfer_title)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT(lesson_id) DO NOTHING`,
          [lesson.id, req.params.id, lesson.video_url, bunny.libraryId, `${lesson.title.slice(0, 130)} [FIA ${lesson.id}]`]);
        await client.query(`UPDATE course_video_migrations SET status='processing',error=NULL,updated_at=NOW()
          WHERE lesson_id=$1 AND status='restored' AND source_url=$2 AND bunny_id IS NOT NULL`,
          [lesson.id, lesson.video_url]);
      }
    });
    res.json(await courseMigrationSummary(req.params.id));
  }));
  app.post(`${base}/advance`, requireAdmin, handler(async (req, res) => {
    await advanceCourseMigration(req.params.id);
    res.json(await courseMigrationSummary(req.params.id));
  }));
  app.post(`${base}/:lessonId/retry`, requireAdmin, handler(async (req, res) => {
    await withCourseMigrationLock(req.params.id, async client => {
      const result = await client.query(`UPDATE course_video_migrations m
        SET status=CASE WHEN bunny_id IS NOT NULL THEN 'processing' ELSE 'pending' END,error=NULL,updated_at=NOW()
        FROM course_lessons l WHERE m.lesson_id=$1 AND m.course_id=$2 AND l.id=m.lesson_id
        AND l.video_url=m.source_url AND m.status IN ('failed','conflict','restored') RETURNING m.lesson_id`,
        [req.params.lessonId, req.params.id]);
      if (!result.rowCount) throw new BunnyError("This transfer cannot be retried because its lesson video changed or it is still active.", 409);
    });
    res.json(await courseMigrationSummary(req.params.id));
  }));
  app.post(`${base}/:lessonId/restore`, requireAdmin, handler(async (req, res) => {
    await withCourseMigrationLock(req.params.id, async client => {
      await client.query("BEGIN");
      try {
        const result = await client.query("SELECT * FROM course_video_migrations WHERE lesson_id=$1 AND course_id=$2 FOR UPDATE", [req.params.lessonId, req.params.id]);
        if (!result.rows[0]?.bunny_id) throw new BunnyError("No migrated video to restore.", 404);
        const job = mapMigration(result.rows[0]);
        const restored = await client.query("UPDATE course_lessons SET video_url=$3,updated_at=NOW() WHERE id=$1 AND video_url=$2 RETURNING id",
          [job.lessonId, bunnyEmbedUrl(job.libraryId, job.bunnyId!), job.sourceUrl]);
        if (!restored.rowCount) throw new BunnyError("The lesson video changed. It was not overwritten.", 409);
        await client.query("UPDATE course_video_migrations SET status='restored',error=NULL,updated_at=NOW() WHERE lesson_id=$1", [job.lessonId]);
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    });
    res.json(await courseMigrationSummary(req.params.id));
  }));
  // Same admin-only policy as existing course lesson content until member rollout.
  app.get("/api/training/lessons/:id/bunny-playback", requireAdmin, handler(async (req, res) => {
    const result = await pool.query(`SELECT l.video_url FROM course_lessons l JOIN courses c ON c.id=l.course_id
      WHERE l.id=$1 AND l.status='published' AND c.status='published'`, [req.params.id]);
    if (!result.rows[0]?.video_url) throw new BunnyError("Published lesson video not found.", 404);
    const { bunny, videoId } = requireConfiguredBunnyReference(result.rows[0].video_url);
    const video = await bunny.rawVideo(videoId);
    if (video.status !== 4) throw new BunnyError("Bunny is still processing this video.", 409);
    res.json(bunny.playback(videoId));
  }));
}

export async function advanceCourseMigration(courseId: string) {
  return withCourseMigrationLock(courseId, async client => {
    const result = await client.query(`SELECT m.* FROM course_video_migrations m
      WHERE course_id=$1 AND status IN ('pending','requested','processing')
      ORDER BY updated_at,lesson_id LIMIT 1`, [courseId]);
    if (!result.rows[0]) return;
    const job = mapMigration(result.rows[0]);
    const details = await client.query(`SELECT l.transcript_chapters,l.title AS lesson_title,c.title,
      (SELECT collection_id FROM course_video_migrations
        WHERE course_id=l.course_id AND library_id=$2 AND collection_id IS NOT NULL
        ORDER BY updated_at,lesson_id LIMIT 1) AS collection_id FROM course_lessons l
      JOIN courses c ON c.id=l.course_id WHERE l.id=$1`, [job.lessonId, job.libraryId]);
    if (!details.rows[0]) return;
    await advanceCourseVideoMigration(job, {
      bunny: new BunnyStream(), courseTitle: details.rows[0].title, lessonTitle: details.rows[0].lesson_title,
      courseCollectionId: details.rows[0].collection_id || undefined,
      chapters: details.rows[0].transcript_chapters || [],
      save: patch => saveMigration(client, job, patch),
      apply: async url => {
        // Idempotent completion after a crash between applying the URL and saving job status.
        const current = await client.query("SELECT video_url FROM course_lessons WHERE id=$1", [job.lessonId]);
        if (current.rows[0]?.video_url === url) return true;
        // Only video_url changes; content/resources/progress are never rewritten.
        const saved = await client.query(`UPDATE course_lessons SET video_url=$3,updated_at=NOW()
          WHERE id=$1 AND video_url=$2 RETURNING id`, [job.lessonId, job.sourceUrl, url]);
        return !!saved.rowCount;
      },
    });
  });
}
