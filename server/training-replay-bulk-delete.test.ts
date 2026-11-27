import { after, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { pool } from "./db";
import { createBulkReplayDeleteHandler, deleteTrainingReplayBatch } from "./training-replay-bulk-delete";

after(() => pool.end());

test("Vault bulk deletion requires admin access and the typed confirmation", async t => {
  let calls: string[][] = [];
  let remove = async (ids: string[]) => ids;
  const app = express();
  app.use(express.json());
  app.post("/bulk-delete", (req, res, next) => {
    if (req.headers.authorization === "admin") next();
    else res.status(req.headers.authorization ? 403 : 401).end();
  }, createBulkReplayDeleteHandler(async ids => { calls.push(ids); return remove(ids); }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/bulk-delete`;
  const request = (body: unknown, authorization = "admin") => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(body),
  });
  try {
    await t.test("guests and ordinary members cannot delete anything", async () => {
      for (const authorization of ["", "member"]) {
        assert.equal((await request({ ids: ["one"], confirmation: "delete" }, authorization)).status, authorization ? 403 : 401);
      }
      assert.equal(calls.length, 0);
    });
    await t.test("empty, malformed, oversized, or unconfirmed requests do not reach storage", async () => {
      for (const body of [{}, { ids: [] }, { ids: ["one"], confirmation: "remove" },
        { ids: ["one"] }, { ids: [null], confirmation: "delete" },
        { ids: [""], confirmation: "delete" }, { ids: Array(501).fill("one"), confirmation: "delete" }]) {
        assert.equal((await request(body)).status, 400);
      }
      assert.equal(calls.length, 0);
    });
    await t.test("81 selected replays are deleted with a single storage call", async () => {
      const ids = Array.from({ length: 81 }, (_, i) => `replay-${i}`);
      const response = await request({ ids, confirmation: "delete" });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { requestedCount: 81, deletedCount: 81, missingCount: 0 });
      assert.deepEqual(calls, [ids]);
    });
    await t.test("duplicate IDs and concurrently removed records have accurate counts", async () => {
      calls = []; remove = async ids => ids.filter(id => id !== "gone");
      const response = await request({ ids: ["one", "one", "gone"], confirmation: " DELETE " });
      assert.deepEqual(await response.json(), { requestedCount: 2, deletedCount: 1, missingCount: 1 });
      assert.deepEqual(calls, [["one", "gone"]]);
    });
    await t.test("database failures do not expose private errors or falsely claim nothing was deleted", async () => {
      remove = async () => { throw new Error("private database details"); };
      const response = await request({ ids: ["one"], confirmation: "delete" });
      assert.equal(response.status, 500);
      const body = await response.json();
      assert.match(body.message, /Refresh the list/);
      assert.doesNotMatch(body.message, /private|nothing was deleted/);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("bulk SQL deletes only selected rows and rolls back completely on a constraint failure", async t => {
  const client = await pool.connect();
  try {
    // All mutations below target these connection-local TEMP tables only.
    await client.query("CREATE TEMP TABLE training_replays (id varchar PRIMARY KEY)");
    await client.query("CREATE TEMP TABLE bulk_test_resources (id varchar PRIMARY KEY,replay_id varchar REFERENCES training_replays(id) ON DELETE CASCADE)");
    await client.query("CREATE TEMP TABLE bulk_test_progress (id varchar PRIMARY KEY,replay_id varchar REFERENCES training_replays(id) ON DELETE CASCADE)");
    await client.query("CREATE TEMP TABLE bulk_test_blocker (replay_id varchar REFERENCES training_replays(id))");
    await t.test("81 selected records and their dependent rows are removed; unselected ones survive", async () => {
      const ids = Array.from({ length: 83 }, (_, i) => `replay-${i}`);
      await client.query("INSERT INTO training_replays SELECT unnest($1::varchar[])", [ids]);
      await client.query("INSERT INTO bulk_test_resources VALUES ('selected','replay-0'),('retained','replay-82')");
      await client.query("INSERT INTO bulk_test_progress VALUES ('selected','replay-80'),('retained','replay-82')");
      const deleted = await deleteTrainingReplayBatch(client, [...ids.slice(0, 81), ids[0]]);
      assert.equal(deleted.length, 81);
      assert.deepEqual((await client.query("SELECT id FROM training_replays ORDER BY id")).rows.map(row => row.id), ["replay-81", "replay-82"]);
      for (const table of ["bulk_test_resources", "bulk_test_progress"]) {
        assert.deepEqual((await client.query(`SELECT id FROM ${table}`)).rows, [{ id: "retained" }]);
      }
    });
    await t.test("a failed batch restores every selected parent and cascaded child", async () => {
      await client.query("INSERT INTO training_replays VALUES ('a'),('b')");
      await client.query("INSERT INTO bulk_test_resources VALUES ('child-a','a')");
      await client.query("INSERT INTO bulk_test_blocker VALUES ('b')");
      await assert.rejects(() => deleteTrainingReplayBatch(client, ["a", "b"]), (error: any) => error.code === "23503");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM training_replays WHERE id IN ('a','b')")).rows[0].n, 2);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM bulk_test_resources WHERE replay_id='a'")).rows[0].n, 1);
    });
  } finally { client.release(true); }
});
