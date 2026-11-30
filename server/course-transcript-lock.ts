import type { RequestHandler } from "express";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { BunnyError } from "./bunny";

export async function markManualCourseTranscript(lessonId: string) {
  await pool.query(`UPDATE course_video_migrations SET
    transcript_status=CASE WHEN status='completed' THEN 'complete' ELSE 'pending' END,
    transcript_error=NULL,transcript_draft=NULL,transcript_segments=NULL,transcript_attempts=0,
    transcript_next_attempt_at=NULL WHERE lesson_id=$1`, [lessonId]);
}

export async function withCourseTranscriptLock<T>(lessonId: string, work: (client: PoolClient) => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  let locked = false;
  try {
    const result = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [`lesson-transcript:${lessonId}`]);
    locked = result.rows[0].locked;
    return locked ? await work(client) : null;
  } finally {
    let destroy = false;
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`lesson-transcript:${lessonId}`]); }
      catch { destroy = true; }
    }
    client.release(destroy);
  }
}

export function protectCourseTranscriptRoute(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    void withCourseTranscriptLock(req.params.id, async () => {
      await handler(req, res, next);
      return true;
    }).then(result => {
      if (result === null && !res.headersSent) res.status(409).json({ message: "This lesson's transcript is being prepared. Please wait for it to finish." });
    }).catch(error => {
      if (!res.headersSent) res.status(error instanceof BunnyError ? error.status : 500).json({ message: "Could not update this transcript. Please retry." });
    });
  };
}
