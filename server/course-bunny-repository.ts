import type { PoolClient } from "pg";
import { pool } from "./db";
import type { MigrationJob } from "./course-bunny-migration";

let schemaReady: Promise<unknown> | undefined;
export function ensureCourseBunnyMigrations() {
  return schemaReady ||= pool.query(`CREATE TABLE IF NOT EXISTS course_video_migrations (
    lesson_id varchar PRIMARY KEY REFERENCES course_lessons(id) ON DELETE CASCADE,
    course_id varchar NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    source_url text NOT NULL, library_id text NOT NULL, collection_id text, bunny_id text,
    transfer_title text NOT NULL, status text NOT NULL DEFAULT 'pending',
    error text, progress integer NOT NULL DEFAULT 0, updated_at timestamp NOT NULL DEFAULT NOW()
  )`).catch(error => { schemaReady = undefined; throw error; });
}

export function mapMigration(row: any): MigrationJob {
  return {
    lessonId: row.lesson_id, courseId: row.course_id, sourceUrl: row.source_url,
    libraryId: row.library_id, collectionId: row.collection_id, bunnyId: row.bunny_id,
    transferTitle: row.transfer_title, status: row.status, error: row.error, progress: row.progress,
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
