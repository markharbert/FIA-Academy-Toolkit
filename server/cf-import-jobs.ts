import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import { sql } from "drizzle-orm";
import { adminAuditLog } from "../shared/schema";
import { pool } from "./db";
import { storage, type TrainingReplayImportRow } from "./storage";
import { recoverSelectedCfLessonTree, type CfTreeNode } from "./cf-import-client";
import type { CfImportJobItem, CfImportJobSummary } from "../shared/cf-import-jobs";

type Job = {
  id: string;
  admin_user_id: string;
  source_title: string;
  status: CfImportJobSummary["status"];
  items: CfImportJobItem[];
  lease_token: string;
};
type Collector = (nodes: unknown[]) => { rows: TrainingReplayImportRow[]; errors: Array<{ row: number; message: string }> };
export class CfImportInputError extends Error {}
// Poll summaries, not recovered lesson HTML. Large selections must not transfer
// all their content from PostgreSQL on every admin progress refresh.
const SUMMARY_COLUMNS = `id, source_title, status, (
  SELECT jsonb_agg(jsonb_build_object(
    'node', jsonb_build_object('cfId', item->'node'->'cfId', 'title', item->'node'->'title'),
    'state', item->'state', 'attempts', item->'attempts',
    'recoveryStatus', item->'recoveryStatus', 'error', item->'error'
  ) ORDER BY position)
  FROM jsonb_array_elements(items) WITH ORDINALITY AS entries(item, position)
) AS items`;

export function summarizeImportJob(job: Job): CfImportJobSummary {
  return {
    id: job.id, sourceTitle: job.source_title, status: job.status,
    total: job.items.length,
    succeeded: job.items.filter(item => item.state === "succeeded").length,
    failed: job.items.filter(item => item.state === "failed").length,
    items: job.items.map(item => ({
      cfId: item.node.cfId, title: item.node.title, state: item.state,
      attempts: item.attempts, recoveryStatus: item.recoveryStatus, error: item.error,
    })),
  };
}

// Validate the complete tree before creating any durable work. Do not accept
// recovered content from the browser as a checkpoint; it must come from CF.
export function buildImportItems(tree: unknown, collect: Collector): CfImportJobItem[] {
  if (!Array.isArray(tree) || JSON.stringify(tree).length > 2_000_000) throw new CfImportInputError("Select a valid tree of up to 500 lessons.");
  let count = 0;
  const walk = (nodes: any[], depth = 0): void => {
    if (depth > 30) throw new CfImportInputError("Course nesting is too deep.");
    for (const node of nodes) {
      if (++count > 2500 || !node || typeof node !== "object") throw new CfImportInputError("Invalid or oversized selection.");
      if (node.type === "module") {
        if (!Array.isArray(node.children)) throw new CfImportInputError("Invalid section children.");
        walk(node.children, depth + 1);
      }
    }
  };
  walk(tree);
  const { rows, errors } = collect(tree);
  if (errors.length) throw new CfImportInputError(errors.map(error => error.message).join(" "));
  if (!rows.length || rows.length > 500) throw new CfImportInputError("Select at least one lesson and no more than 500.");
  const categories = new Map(rows.map(row => [row.externalId, row.category]));
  const items: CfImportJobItem[] = [];
  const visit = (nodes: CfTreeNode[]) => {
    for (const node of nodes) {
      if (node.type === "module") visit(node.children);
      else items.push({
        node: { type: "lesson", cfId: node.cfId, title: node.title, sourceUrl: node.sourceUrl,
          published: node.published, sortOrder: node.sortOrder, children: [] },
        category: categories.get(`cf-lesson-${node.cfId}`) ?? null,
        state: "pending", attempts: 0,
      });
    }
  };
  visit(tree);
  return items;
}

export class CfImportJobRunner {
  private busy = false;
  constructor(private collect: Collector, private recover = recoverSelectedCfLessonTree) {}

  async create(adminId: string, body: any): Promise<CfImportJobSummary> {
    if (typeof body.requestKey !== "string" || !/^[\w-]{16,100}$/.test(body.requestKey)) throw new CfImportInputError("A valid request key is required.");
    if (typeof body.cfCourseId !== "string" || !body.cfCourseId || body.cfCourseId.length > 200) throw new CfImportInputError("A source course is required.");
    const items = buildImportItems(body.filteredTree, this.collect);
    const { rows } = await pool.query<Job>(`
      INSERT INTO cf_import_jobs (admin_user_id, request_key, source_course_id, source_title, items)
      VALUES ($1,$2,$3,$4,$5::jsonb)
      ON CONFLICT (admin_user_id, request_key) DO UPDATE SET request_key = EXCLUDED.request_key
      RETURNING *
    `, [adminId, body.requestKey, body.cfCourseId, String(body.cfCourseTitle || "ClickFunnels import").slice(0, 500), JSON.stringify(items)]);
    return summarizeImportJob(rows[0]);
  }

  async list(): Promise<CfImportJobSummary[]> {
    const { rows } = await pool.query<Job>(`SELECT ${SUMMARY_COLUMNS} FROM cf_import_jobs
      ORDER BY CASE WHEN status IN ('queued','running') THEN 0 WHEN status='completed_with_errors' THEN 1 ELSE 2 END,
      created_at DESC LIMIT 20`);
    return rows.map(summarizeImportJob);
  }

  async get(id: string): Promise<CfImportJobSummary | undefined> {
    const { rows } = await pool.query<Job>(`SELECT ${SUMMARY_COLUMNS} FROM cf_import_jobs WHERE id = $1`, [id]);
    return rows[0] && summarizeImportJob(rows[0]);
  }

  async retry(id: string, lessonIds?: string[]): Promise<CfImportJobSummary | undefined> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<Job>("SELECT * FROM cf_import_jobs WHERE id = $1 FOR UPDATE", [id]);
      const job = rows[0];
      if (!job) { await client.query("ROLLBACK"); return undefined; }
      if (job.status === "running" || job.status === "queued") {
        await client.query("COMMIT");
        return summarizeImportJob(job);
      }
      for (const item of job.items) {
        if (item.state === "failed" && (!lessonIds || lessonIds.includes(item.node.cfId))) {
          item.state = item.recovered ? "recovered" : "pending";
          delete item.error;
        }
      }
      const hasWork = job.items.some(item => ["pending", "recovering", "recovered"].includes(item.state));
      // Never revoke a live worker's lease while retrying other items.
      const { rows: updated } = await client.query<Job>(`
        UPDATE cf_import_jobs SET items=$2::jsonb,
          status=CASE WHEN status='running' THEN status ELSE $3 END, updated_at=now()
        WHERE id=$1 RETURNING *
      `, [id, JSON.stringify(job.items), hasWork ? "queued" : job.status]);
      await client.query("COMMIT");
      return summarizeImportJob(updated[0]);
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  // One lesson per claim: request deadlines never govern job execution. An
  // expired lease is reclaimable after process loss, without a startup reset
  // that could steal work from another live instance.
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    let job: Job | undefined;
    try {
      const token = randomUUID();
      const { rows } = await pool.query<Job>(`
        WITH candidate AS (
          SELECT id FROM cf_import_jobs
          WHERE status IN ('queued','running') AND (lease_until IS NULL OR lease_until < now())
          ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE cf_import_jobs j SET status='running', lease_token=$1,
          lease_until=now()+interval '3 minutes', updated_at=now()
        FROM candidate WHERE j.id=candidate.id RETURNING j.*
      `, [token]);
      job = rows[0];
      if (!job) return;
      const item = job.items.find(item => ["pending", "recovering", "recovered"].includes(item.state));
      if (!item) { await this.release(job); return; }
      const { rows: admins } = await pool.query("SELECT email FROM users WHERE id=$1 AND is_admin=true AND NOT coalesce(is_disabled,false)", [job.admin_user_id]);
      if (!admins.length) {
        for (const entry of job.items) {
          if (["pending", "recovering", "recovered"].includes(entry.state)) {
            entry.state = "failed"; entry.error = "The importing admin no longer has access. Restore access before retrying.";
          }
        }
        await this.release(job);
        return;
      }
      item.attempts++;
      let recoveredCheckpoint = item.recovered;
      try {
        if (!item.recovered) {
          item.state = "recovering";
          await this.checkpoint(job);
          const [recovered] = await this.recover([structuredClone(item.node)], admins[0].email ?? undefined);
          item.recoveryStatus = recovered.recoveryStatus;
          if (recovered.recoveryStatus === "unavailable") throw new Error("Lesson content is unavailable in ClickFunnels.");
          item.recovered = recovered;
          recoveredCheckpoint = recovered;
          item.state = "recovered";
          await this.checkpoint(job);
        }
        const { rows: replayRows, errors } = this.collect([item.recovered]);
        if (errors.length || !replayRows.length) throw new Error("Recovered lesson could not be validated.");
        replayRows[0].category = item.category;
        await storage.importTrainingReplays(replayRows, async (result, tx) => {
          const authorized = await tx.execute(sql`SELECT id FROM users WHERE id=${job!.admin_user_id}
            AND is_admin=true AND NOT coalesce(is_disabled,false) FOR SHARE`);
          if (!authorized.rowCount) throw new Error("Importing admin no longer has access.");
          // Transcript queue and successful-item checkpoint commit together
          // with the replay, closing the crash window between these writes.
          const queued = await tx.execute(sql`
            UPDATE training_replays SET transcript_processing_status='queued',
              transcript_processing_error=NULL, transcript_processing_attempts=0,
              transcript_processing_queued_at=now(), transcript_processing_started_at=NULL,
              transcript_processing_next_attempt_at=now()
            WHERE external_id=${replayRows[0].externalId}
              AND video_url ~* '(^|[./])vimeo\\.com/'
              AND transcript_text IS NULL
              AND transcript_processing_status NOT IN ('queued','processing')
            RETURNING id
          `);
          item.state = "succeeded";
          delete item.error;
          // Success is final for this job. Retain recovery checkpoints only for
          // unfinished/failed items, not a second permanent copy of every page.
          delete item.recovered;
          item.result = { ...result, transcriptionsQueued: queued.rowCount ?? 0 };
          const saved = await tx.execute(sql`
            UPDATE cf_import_jobs SET items=${JSON.stringify(job!.items)}::jsonb, updated_at=now()
            WHERE id=${job!.id} AND lease_token=${job!.lease_token} RETURNING id
          `);
          if (!saved.rowCount) throw new Error("Import lease was lost; replay write rolled back.");
          await tx.insert(adminAuditLog).values({
            adminUserId: job!.admin_user_id,
            action: "cf_training_replay_import",
            metadataJson: { jobId: job!.id, externalId: replayRows[0].externalId, replayCount: 1, ...item.result },
          });
        });
      } catch (error) {
        item.state = "failed";
        item.recovered = recoveredCheckpoint;
        delete item.result;
        item.error = error instanceof Error && /timed out|could not be recovered|unavailable/i.test(error.message)
          ? "ClickFunnels content was unavailable or recovery timed out. Check lesson access and retry this item."
          : "Could not save this lesson. Retry to reuse any recovered content.";
        if (!item.recovered) item.recoveryStatus = error instanceof Error && /timed out/i.test(error.message) ? "timed_out" : "unavailable";
        console.error("[CF import jobs] lesson failed", item.node.cfId, error instanceof Error ? error.name : "Error");
      }
      await this.release(job);
    } finally { this.busy = false; }
  }

  private async checkpoint(job: Job): Promise<void> {
    const result = await pool.query(`
      UPDATE cf_import_jobs SET items=$3::jsonb, lease_until=now()+interval '3 minutes', updated_at=now()
      WHERE id=$1 AND lease_token=$2 RETURNING id
    `, [job.id, job.lease_token, JSON.stringify(job.items)]);
    if (!result.rowCount) throw new Error("Import lease was lost.");
  }

  private async release(job: Job): Promise<void> {
    const hasWork = job.items.some(item => ["pending", "recovering", "recovered"].includes(item.state));
    const status = hasWork ? "queued" : job.items.some(item => item.state === "failed") ? "completed_with_errors" : "completed";
    await pool.query(`
      UPDATE cf_import_jobs SET items=$3::jsonb,status=$4,lease_token=NULL,lease_until=NULL,updated_at=now()
      WHERE id=$1 AND lease_token=$2
    `, [job.id, job.lease_token, JSON.stringify(job.items), status]);
  }
}

export function registerCfImportJobRoutes(app: Express, requireAdmin: RequestHandler, runner: CfImportJobRunner) {
  app.get("/api/admin/cf/import/jobs", requireAdmin, async (_req, res, next) => {
    try { res.json({ jobs: await runner.list() }); } catch (error) { next(error); }
  });
  app.get("/api/admin/cf/import/jobs/:id", requireAdmin, async (req, res, next) => {
    try {
      const job = await runner.get(req.params.id);
      if (!job) return res.status(404).json({ message: "Import job not found." });
      res.json(job);
    } catch (error) { next(error); }
  });
  app.post("/api/admin/cf/import/jobs/:id/retry", requireAdmin, async (req, res, next) => {
    const ids = req.body?.lessonIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || ids.some(id => typeof id !== "string"))) {
      return res.status(400).json({ message: "lessonIds must be an array of lesson IDs." });
    }
    try {
      const job = await runner.retry(req.params.id, ids);
      if (!job) return res.status(404).json({ message: "Import job not found." });
      res.json(job);
    } catch (error) { next(error); }
  });
}

export function startCfImportJobWorker(runner: CfImportJobRunner) {
  const poll = () => void runner.tick().catch(error => console.error("[CF import jobs] poll failed:", error instanceof Error ? error.message : "Database error"));
  const timer = setInterval(poll, 2_000);
  timer.unref();
  poll();
}
