import type { RequestHandler } from "express";
import { pool } from "./db";

/** Serialize catalog moves with replay/course attachments across instances. */
export async function withBunnyAttachmentLock<T>(work: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended('bunny-video-attachments',0))");
    locked = true;
    return await work();
  } finally {
    let destroy = !locked;
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock(hashtextextended('bunny-video-attachments',0))"); }
      catch { destroy = true; }
    }
    client.release(destroy);
  }
}

export function protectBunnyAttachmentRoute(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    void withBunnyAttachmentLock(async () => { await handler(req, res, next); })
      .catch(() => { if (!res.headersSent) res.status(503).json({ message: "Video changes are temporarily unavailable. Please retry." }); });
  };
}
