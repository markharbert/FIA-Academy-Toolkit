import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { trainingReplays, vaultVideoMigrations } from "../shared/schema";
import { BunnyError } from "./bunny";
import { bunnyEmbedUrl } from "../shared/bunny-video";

export type VaultMigration = typeof vaultVideoMigrations.$inferSelect;
export type MigrationState = VaultMigration["state"];
export type MigrationReplay = Pick<typeof trainingReplays.$inferSelect, "id" | "title" | "videoUrl">;
export interface MigrationStore {
  inventory(): Promise<Array<MigrationReplay & { migration: VaultMigration | null }>>;
  replay(id: string): Promise<MigrationReplay | undefined>;
  get(id: string): Promise<VaultMigration | undefined>;
  insert(row: typeof vaultVideoMigrations.$inferInsert): Promise<VaultMigration>;
  save(id: string, patch: Partial<VaultMigration>): Promise<VaultMigration>;
  exclusive<T>(id: string, work: () => Promise<T>): Promise<T>;
  commit(row: VaultMigration): Promise<VaultMigration>;
}

export class PgMigrationStore implements MigrationStore {
  private readonly connections = new AsyncLocalStorage<PoolClient>();
  private get db() { return drizzle(this.connections.getStore() || pool); }
  async inventory() {
    const rows = await this.db.select({
      id: trainingReplays.id, title: trainingReplays.title, videoUrl: trainingReplays.videoUrl,
      migration: vaultVideoMigrations,
    }).from(trainingReplays).leftJoin(vaultVideoMigrations, eq(trainingReplays.id, vaultVideoMigrations.replayId))
      .orderBy(trainingReplays.title);
    return rows;
  }
  async replay(id: string) {
    const [row] = await this.db.select({ id: trainingReplays.id, title: trainingReplays.title, videoUrl: trainingReplays.videoUrl })
      .from(trainingReplays).where(eq(trainingReplays.id, id));
    return row;
  }
  async get(id: string) {
    const [row] = await this.db.select().from(vaultVideoMigrations).where(eq(vaultVideoMigrations.replayId, id));
    return row;
  }
  async insert(row: typeof vaultVideoMigrations.$inferInsert) {
    const [saved] = await this.db.insert(vaultVideoMigrations).values(row).returning();
    return saved;
  }
  async save(id: string, patch: Partial<VaultMigration>) {
    const [row] = await this.db.update(vaultVideoMigrations).set({ ...patch, updatedAt: new Date() })
      .where(eq(vaultVideoMigrations.replayId, id)).returning();
    if (!row) throw new BunnyError("Migration not found.", 404);
    return row;
  }
  async exclusive<T>(id: string, work: () => Promise<T>) {
    const connection = await pool.connect();
    let locked = false;
    try {
      // Session lock survives HTTP disconnects, works across servers, and is released on a crash.
      const result = await connection.query("SELECT pg_try_advisory_lock(hashtextextended($1, 203)) AS locked", [id]);
      locked = result.rows[0].locked;
      if (!locked) throw new BunnyError("This migration is busy. Check its status before retrying.", 409);
      return await this.connections.run(connection, work);
    } finally {
      if (locked) await connection.query("SELECT pg_advisory_unlock(hashtextextended($1, 203))", [id]).catch(() => {});
      connection.release();
    }
  }
  async commit(row: VaultMigration) {
    return this.db.transaction(async (tx) => {
      // A concurrent editor may have replaced the source; never overwrite that video.
      const changed = await tx.update(trainingReplays).set({
        videoUrl: bunnyEmbedUrl(row.libraryId, row.videoId!),
        updatedAt: new Date(),
      }).where(and(eq(trainingReplays.id, row.replayId), eq(trainingReplays.videoUrl, row.sourceUrl)))
        .returning({ id: trainingReplays.id });
      if (!changed.length) throw new BunnyError("The replay video changed after migration approval. No URL was replaced.", 409);
      const [saved] = await tx.update(vaultVideoMigrations).set({
        state: "completed", completedAt: new Date(), updatedAt: new Date(), error: null,
      }).where(eq(vaultVideoMigrations.replayId, row.replayId)).returning();
      return saved;
    });
  }
}
