import type { PoolClient } from "pg";
import { pool } from "./db";
import type { MigrationJob } from "./course-bunny-migration";

let schemaReady: Promise<unknown> | undefined;
export function ensureCourseBunnyMigrations() {
  // Schema is declared in shared/schema.ts and applied to production by Publish.
  // Runtime code only verifies availability; it never changes production schema.
  return schemaReady ||= pool.query(
    "SELECT lesson_id,source_only,publish_when_ready,transcript_status FROM course_video_migrations LIMIT 0",
  ).catch(error => { schemaReady = undefined; throw error; });
}

export function mapMigration(row: any): MigrationJob {
  return {
    lessonId: row.lesson_id, courseId: row.course_id, sourceUrl: row.source_url,
    libraryId: row.library_id, collectionId: row.collection_id, bunnyId: row.bunny_id,
    transferTitle: row.transfer_title, status: row.status, error: row.error, progress: row.progress,
    sourceOnly: row.source_only || false,
    publishWhenReady: row.publish_when_ready || false,
  };
}

// A session advisory lock covers external API calls too, across all app instances.
export async function withCourseMigrationLock<T>(courseId: string, work: (client: PoolClient) => Promise<T>) {
  await ensureCourseBunnyMigrations();
  const client = await pool.connect();
  let locked = false;
  try {
    const result = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [`course-bunny:${courseId}`]);
    locked = result.rows[0].locked;
    if (!locked) return null;
    return await work(client);
  } finally {
    let destroy = false;
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`course-bunny:${courseId}`]); }
      catch { destroy = true; }
    }
    client.release(destroy);
  }
}

export async function saveMigration(client: PoolClient, job: MigrationJob, patch: Partial<MigrationJob>) {
  const next = { ...job, ...patch };
  await client.query(`UPDATE course_video_migrations SET collection_id=$2,bunny_id=$3,status=$4,error=$5,progress=$6,updated_at=NOW() WHERE lesson_id=$1`,
    [job.lessonId, next.collectionId, next.bunnyId, next.status, next.error, next.progress]);
}

export async function attachCourseBunnyVideo(client: PoolClient, job: MigrationJob, url: string) {
  const current = await client.query("SELECT video_url FROM course_lessons WHERE id=$1", [job.lessonId]);
  if (current.rows[0]?.video_url === url) return true;
  const saved = await client.query(`UPDATE course_lessons SET video_url=$3,updated_at=NOW(),
    status=CASE WHEN $5::boolean AND status='draft' THEN 'published' ELSE status END
    WHERE id=$1 AND (video_url=$2 OR ($4::boolean AND video_url IS NULL)) RETURNING id`,
  [job.lessonId, job.sourceUrl, url, job.sourceOnly || false, job.publishWhenReady || false]);
  return !!saved.rowCount;
}
