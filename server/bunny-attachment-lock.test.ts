import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { withBunnyAttachmentLock } from "./bunny-attachment-lock";

test("contending video saves release connections so the lock owner's storage query can finish", { timeout: 15_000 }, async () => {
  // More contenders than pool connections reproduces the old blocking-lock deadlock.
  const database = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 3000 });
  let active = 0;
  let completed = 0;
  try {
    await Promise.all(Array.from({ length: 12 }, () => withBunnyAttachmentLock(async () => {
      active++;
      assert.equal(active, 1, "protected writes remain serialized");
      await delay(15);
      const result = await database.query("SELECT 1 AS saved");
      assert.equal(result.rows[0].saved, 1);
      completed++;
      active--;
    }, database)));
    assert.equal(completed, 12);
    assert.equal(database.waitingCount, 0);
    assert.equal(database.idleCount, database.totalCount);
  } finally { await database.end(); }
});
