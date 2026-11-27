import type { RequestHandler } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";

const requestSchema = z.object({
  ids: z.array(z.string().trim().min(1).max(200)).min(1).max(500),
  confirmation: z.string().trim().toLowerCase().pipe(z.literal("delete")),
});

/** One statement: FK cleanup succeeds as a unit or PostgreSQL rolls it back. */
export async function deleteTrainingReplayBatch(connection: Pick<PoolClient, "query">, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const result = await connection.query<{ id: string }>(
    "DELETE FROM training_replays WHERE id=ANY($1::varchar[]) RETURNING id", [unique],
  );
  return result.rows.map(row => row.id);
}

export function createBulkReplayDeleteHandler(remove: (ids: string[]) => Promise<string[]>): RequestHandler {
  return async (req, res) => {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: "Select between 1 and 500 Vault replays and type delete to confirm." });
      return;
    }
    const ids = [...new Set(parsed.data.ids)];
    try {
      const deleted = await remove(ids);
      res.json({ requestedCount: ids.length, deletedCount: deleted.length, missingCount: ids.length - deleted.length });
    } catch {
      // A lost connection can leave the commit outcome unknown. Never claim
      // nothing was deleted; retrying these exact IDs is safe after a refresh.
      res.status(500).json({ message: "Could not confirm bulk deletion. Refresh the list before trying again." });
    }
  };
}
