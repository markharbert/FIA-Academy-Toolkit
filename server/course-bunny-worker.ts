import { pool } from "./db";
import { bunnyConfiguration } from "./bunny";
import { ensureCourseBunnyMigrations } from "./course-bunny-repository";
import { advanceCourseMigration } from "./course-bunny-routes";

let working: Promise<void> | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

export async function runCourseVideoImportBatch(next: () => Promise<string | undefined>, advance: (course: string) => Promise<unknown>) {
  for (let i = 0; i < 8; i++) {
    const course = await next();
    if (!course) break;
    if (await advance(course) === null) break;
  }
}

export function wakeCourseBunnyImportWorker() {
  if (working) return working;
  if (!bunnyConfiguration().configured) return Promise.resolve();
  working = (async () => {
    await ensureCourseBunnyMigrations();
    // Bound work per pass; persisted timestamps rotate fairly among all jobs.
    await runCourseVideoImportBatch(async () => {
      const { rows } = await pool.query(`SELECT course_id FROM course_video_migrations
        WHERE status IN ('pending','requested','processing')
        AND (status='pending' OR updated_at < NOW() - INTERVAL '10 seconds')
        ORDER BY updated_at,lesson_id LIMIT 1`);
      return rows[0]?.course_id;
    }, advanceCourseMigration);
  })().catch(() => {
    console.warn("[Course Bunny imports] Processing paused; persisted jobs will retry on the next pass.");
  }).finally(() => { working = undefined; });
  return working;
}

export function startCourseBunnyImportWorker() {
  if (timer) return;
  timer = setInterval(() => void wakeCourseBunnyImportWorker(), 5000);
  timer.unref();
  void wakeCourseBunnyImportWorker();
}
