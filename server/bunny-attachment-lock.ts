import type { RequestHandler } from "express";
import { pool } from "./db";
import type { Pool } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { BunnyError } from "./bunny";

/** Serialize catalog moves with replay/course attachments across instances. */
export async function withBunnyAttachmentLock<T>(work: () => Promise<T>, connectionPool: Pick<Pool, "connect"> = pool): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (true) {
    const client = await connectionPool.connect();
    let locked = false;
    let destroy = false;
    try {
      // Never block in PostgreSQL while reserving a shared pool connection.
      // The winner's storage calls need pool capacity to finish its work.
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtextextended('bunny-video-attachments',0)) AS locked")).rows[0].locked;
      if (locked) return await work();
    } catch (error) {
      if (!locked) destroy = true;
      throw error;
    } finally {
      if (locked) {
        try { await client.query("SELECT pg_advisory_unlock(hashtextextended('bunny-video-attachments',0))"); }
        catch { destroy = true; }
      }
      client.release(destroy);
    }
    if (Date.now() >= deadline) throw new BunnyError("Another video change is still running. Please retry.", 409);
    await delay(25);
  }
}

export function protectBunnyAttachmentRoute(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    void withBunnyAttachmentLock(async () => { await handler(req, res, next); })
      .catch(error => {
        if (!res.headersSent) res.status(error instanceof BunnyError ? error.status : 503)
          .json({ message: error instanceof BunnyError ? error.message : "Video changes are temporarily unavailable. Please retry." });
      });
  };
}
