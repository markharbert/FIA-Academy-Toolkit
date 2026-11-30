import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool, db } from "./db";
import { storage, type TrainingReplayImportRow } from "./storage";
import { CfImportJobRunner, buildImportItems, registerCfImportJobRoutes } from "./cf-import-jobs";
import { requireAdmin } from "./routes";
import type { CfTreeNode } from "./cf-import-client";

const lesson = (id: string): CfTreeNode => ({
  cfId: id, type: "lesson", title: `Source ${id}`, children: [], sortOrder: 0, published: true,
});
const collect = (nodes: unknown[]) => ({
  rows: (nodes as CfTreeNode[]).map(node => ({
    externalId: `cf-lesson-${node.cfId}`, title: node.title, category: null,
    videoUrl: node.videoUrl ?? null, content: node.content ?? null,
    description: node.description ?? null, thumbnailUrl: node.thumbnailUrl ?? null,
    resources: node.resources ?? [],
  } satisfies TrainingReplayImportRow)),
  errors: [],
});

test("durable Vault imports (database writes rolled back)", async t => {
  // Use real SQL/constraints and storage, but keep every fixture, catalog
  // renumbering and job write in a single rolled-back transaction.
  const client = await pool.connect();
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  const originalTransaction = db.transaction;
  let sequence = 0;
  await client.query("BEGIN");
  (pool as any).query = client.query.bind(client);
  (pool as any).connect = async () => ({
    query: async (query: string, params?: unknown[]) => {
      if (query === "BEGIN") return client.query("SAVEPOINT retry_job");
      if (query === "COMMIT") return client.query("RELEASE SAVEPOINT retry_job");
      if (query === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT retry_job");
      return client.query(query, params);
    },
    release() {},
  });
  (db as any).transaction = async (fn: any) => {
    const savepoint = `import_write_${++sequence}`;
    await client.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await fn(db);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      throw error;
    }
  };
  const prefix = `cf-job-test-${randomUUID()}`;
  const adminId = `${prefix}-admin`;
  const memberId = `${prefix}-member`;
  const disabledId = `${prefix}-disabled`;
  const calls: string[] = [];
  let failRecovery = true;
  const recover = async (tree: CfTreeNode[]) => {
    calls.push(tree[0].cfId);
    if (tree[0].cfId.endsWith("-fail") && failRecovery) throw new Error("Content unavailable");
    return tree.map(node => ({ ...node, content: "<p>Recovered page</p>", description: "Source description",
      videoUrl: "https://player.vimeo.com/video/123456789", recoveryStatus: "recovered" as const,
      resources: [{ name: "Worksheet", url: "https://example.com/worksheet.pdf", kind: "pdf" as const }] }));
  };
  const runner = new CfImportJobRunner(collect, recover);
  const create = (nodes: CfTreeNode[], requestKey = randomUUID()) => runner.create(adminId, {
    requestKey, cfCourseId: "source", cfCourseTitle: "Test source", filteredTree: nodes,
  });
  try {
    await client.query(`INSERT INTO users(id,email,is_admin,is_disabled) VALUES
      ($1,'import-admin@example.test',true,false),($2,'import-member@example.test',false,false),
      ($3,'import-disabled@example.test',true,true)`, [adminId, memberId, disabledId]);

    await t.test("creation is immediate, validates input and deduplicates request keys", async () => {
      const key = randomUUID();
      const job = await create([lesson(`${prefix}-good`), lesson(`${prefix}-fail`)], key);
      assert.equal(job.status, "queued");
      assert.equal(job.total, 2);
      assert.equal(calls.length, 0);
      assert.equal((await create([lesson(`${prefix}-good`)], key)).id, job.id);
      await assert.rejects(create([]), /at least one/);
      assert.throws(() => buildImportItems("bad", collect), /valid tree/);
      assert.throws(() => buildImportItems([null], collect), /Invalid/);
    });

    let jobId: string;
    await t.test("individual failures do not undo successful drafts and retries skip successes", async () => {
      jobId = (await runner.list())[0].id;
      await runner.tick();
      assert.equal((await runner.get(jobId))?.succeeded, 1);
      const replay = (await client.query("SELECT * FROM training_replays WHERE external_id=$1", [`cf-lesson-${prefix}-good`])).rows[0];
      assert.equal(replay.status, "draft");
      assert.equal(replay.transcript_processing_status, "queued");
      assert.equal(replay.content, "<p>Recovered page</p>");
      await runner.tick();
      const failed = await runner.get(jobId);
      assert.equal(failed?.status, "completed_with_errors");
      assert.equal(failed?.failed, 1);
      assert.equal((await client.query("SELECT id FROM training_replays WHERE external_id=$1", [`cf-lesson-${prefix}-fail`])).rowCount, 0);
      failRecovery = false;
      await runner.retry(jobId, [`${prefix}-fail`]);
      await new CfImportJobRunner(collect, recover).tick();
      assert.equal((await runner.get(jobId))?.status, "completed");
      assert.equal(calls.filter(id => id.endsWith("-good")).length, 1);
      await runner.retry(jobId);
      await runner.tick();
      assert.equal(calls.length, 3);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM training_replays WHERE external_id=ANY($1)", [[`cf-lesson-${prefix}-good`, `cf-lesson-${prefix}-fail`]])).rows[0].n, 2);
    });

    await t.test("a restart resumes expired recovery leases, but not live leases", async () => {
      const job = await create([lesson(`${prefix}-restart`)]);
      const items = (await client.query("SELECT items FROM cf_import_jobs WHERE id=$1", [job.id])).rows[0].items;
      items[0].state = "recovering";
      await client.query("UPDATE cf_import_jobs SET status='running', items=$2, lease_token='old-process', lease_until=now()+interval '1 minute' WHERE id=$1", [job.id, JSON.stringify(items)]);
      await new CfImportJobRunner(collect, recover).tick();
      assert.equal((await runner.get(job.id))?.succeeded, 0);
      await client.query("UPDATE cf_import_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [job.id]);
      await new CfImportJobRunner(collect, recover).tick();
      assert.equal((await runner.get(job.id))?.succeeded, 1);
    });

    await t.test("saved recovery survives a restart and a failed write without another CF request", async () => {
      const job = await create([lesson(`${prefix}-checkpoint`)]);
      const items = (await client.query("SELECT items FROM cf_import_jobs WHERE id=$1", [job.id])).rows[0].items;
      items[0].state = "recovered";
      items[0].recovered = { ...items[0].node, content: "<p>Saved checkpoint</p>", recoveryStatus: "partial" };
      items[0].recoveryStatus = "partial";
      await client.query("UPDATE cf_import_jobs SET items=$2 WHERE id=$1", [job.id, JSON.stringify(items)]);
      const originalImport = storage.importTrainingReplays;
      storage.importTrainingReplays = async () => { throw new Error("temporary database error"); };
      const count = calls.length;
      try { await new CfImportJobRunner(collect, recover).tick(); }
      finally { storage.importTrainingReplays = originalImport; }
      assert.equal((await runner.get(job.id))?.failed, 1);
      await runner.retry(job.id);
      await new CfImportJobRunner(collect, recover).tick();
      assert.equal(calls.length, count);
      assert.equal((await runner.get(job.id))?.succeeded, 1);
    });

    await t.test("existing published records keep edited fields, identity, resources and transcript", async () => {
      const externalId = `cf-lesson-${prefix}-good`;
      const original = (await client.query("SELECT * FROM training_replays WHERE external_id=$1", [externalId])).rows[0];
      await client.query(`UPDATE training_replays SET title='Admin title',slug=$2,video_url='https://vimeo.com/99999',
        content='<p>Admin notes</p>',description='Admin description',thumbnail_url='https://example.com/admin.jpg',
        category='Admin category',status='published',transcript_text='Edited transcript',tags='[\"Admin tag\"]',
        transcript_processing_status='complete' WHERE id=$1`, [original.id, `${prefix}-admin-slug`]);
      await create([lesson(`${prefix}-good`)]);
      await runner.tick();
      const current = (await client.query("SELECT * FROM training_replays WHERE id=$1", [original.id])).rows[0];
      assert.equal(current.title, "Admin title");
      assert.equal(current.slug, `${prefix}-admin-slug`);
      assert.equal(current.content, "<p>Admin notes</p>");
      assert.equal(current.description, "Admin description");
      assert.equal(current.category, "Admin category");
      assert.equal(current.thumbnail_url, "https://example.com/admin.jpg");
      assert.equal(current.status, "published");
      assert.equal(current.video_url, "https://vimeo.com/99999");
      assert.equal(current.transcript_text, "Edited transcript");
      assert.equal(current.transcript_processing_status, "complete");
      assert.deepEqual(current.tags, ["Admin tag"]);
      assert.equal((await client.query("SELECT count(*)::int n FROM training_replay_resources WHERE replay_id=$1", [original.id])).rows[0].n, 1);
    });

    await t.test("an existing empty draft is filled without changing its title, slug, or status", async () => {
      const id = `${prefix}-draft`;
      const { rows } = await client.query(`INSERT INTO training_replays
        (title,slug,external_id,status,sort_order) VALUES ('Draft admin title',$1,$2,'draft',99999) RETURNING id`,
      [id, `cf-lesson-${id}`]);
      await create([lesson(id)]);
      await runner.tick();
      const draft = (await client.query("SELECT * FROM training_replays WHERE id=$1", [rows[0].id])).rows[0];
      assert.equal(draft.title, "Draft admin title");
      assert.equal(draft.slug, id);
      assert.equal(draft.status, "draft");
      assert.equal(draft.content, "<p>Recovered page</p>");
      assert.equal(draft.description, "Source description");
      assert.equal(draft.video_url, "https://player.vimeo.com/video/123456789");
    });

    await t.test("a content-only recovered lesson remains valid without a video or transcript queue", async () => {
      const job = await create([lesson(`${prefix}-text-only`)]);
      const items = (await client.query("SELECT items FROM cf_import_jobs WHERE id=$1", [job.id])).rows[0].items;
      items[0].state = "recovered";
      items[0].recovered = { ...items[0].node, content: "<p>Text only</p>", recoveryStatus: "partial" };
      await client.query("UPDATE cf_import_jobs SET items=$2 WHERE id=$1", [job.id, JSON.stringify(items)]);
      await runner.tick();
      const replay = (await client.query("SELECT * FROM training_replays WHERE external_id=$1", [`cf-lesson-${prefix}-text-only`])).rows[0];
      assert.equal(replay.video_url, null);
      assert.equal(replay.transcript_processing_status, "idle");
      assert.equal((await runner.get(job.id))?.succeeded, 1);
      const checkpoint = (await client.query("SELECT items FROM cf_import_jobs WHERE id=$1", [job.id])).rows[0].items[0];
      assert.equal(checkpoint.recovered, undefined);
    });

    await t.test("lease loss rolls back replay writes and transcript queue together", async () => {
      const job = await create([lesson(`${prefix}-stale`)]);
      const originalImport = storage.importTrainingReplays.bind(storage);
      storage.importTrainingReplays = async (rows, commit) => originalImport(rows, async (result, tx) => {
        await client.query("UPDATE cf_import_jobs SET lease_token='new-owner' WHERE id=$1", [job.id]);
        await commit!(result, tx);
      });
      try { await runner.tick(); } finally { storage.importTrainingReplays = originalImport; }
      assert.equal((await client.query("SELECT id FROM training_replays WHERE external_id=$1", [`cf-lesson-${prefix}-stale`])).rowCount, 0);
      // The test's ownership change was itself rolled back with the transaction.
      await client.query("UPDATE cf_import_jobs SET status='completed_with_errors',lease_until=NULL WHERE id=$1", [job.id]);
    });

    await t.test("revoked admins cannot execute queued imports", async () => {
      const job = await create([lesson(`${prefix}-revoked`)]);
      await client.query("UPDATE users SET is_admin=false WHERE id=$1", [adminId]);
      const count = calls.length;
      await runner.tick();
      assert.equal((await runner.get(job.id))?.failed, 1);
      assert.equal(calls.length, count);
      await client.query("UPDATE users SET is_admin=true WHERE id=$1", [adminId]);
    });

    await t.test("job read and retry APIs enforce the real admin middleware", async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { (req as any).session = { userId: req.get("x-test-user") }; next(); });
      registerCfImportJobRoutes(app, requireAdmin, runner);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>(resolve => server.once("listening", resolve));
      const address = server.address() as { port: number };
      const base = `http://127.0.0.1:${address.port}/api/admin/cf/import/jobs`;
      try {
        for (const [user, status] of [[undefined, 401], [memberId, 403], [disabledId, 403], [adminId, 200]] as const) {
          const headers: Record<string, string> = user ? { "x-test-user": user } : {};
          assert.equal((await fetch(base, { headers })).status, status);
          assert.equal((await fetch(`${base}/${jobId!}`, { headers })).status, status);
          assert.equal((await fetch(`${base}/${jobId!}/retry`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" })).status, status);
        }
        assert.equal((await fetch(`${base}/missing`, { headers: { "x-test-user": adminId } })).status, 404);
        assert.equal((await fetch(`${base}/${jobId!}/retry`, { method: "POST", headers: { "x-test-user": adminId, "content-type": "application/json" }, body: '{"lessonIds":"bad"}' })).status, 400);
        const publicJob = await (await fetch(`${base}/${jobId!}`, { headers: { "x-test-user": adminId } })).json();
        assert.equal("node" in publicJob.items[0], false);
        assert.equal("recovered" in publicJob.items[0], false);
      } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    });
  } finally {
    (pool as any).query = originalQuery;
    (pool as any).connect = originalConnect;
    (db as any).transaction = originalTransaction;
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});
