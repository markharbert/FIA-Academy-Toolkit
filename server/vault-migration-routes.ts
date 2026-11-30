import type { Express, RequestHandler, Request, Response } from "express";
import { z } from "zod";
import { BunnyError } from "./bunny";
import { VaultMigrationService } from "./vault-migration";
import { PgMigrationStore } from "./vault-migration-store";

export function registerVaultMigrationRoutes(app: Express, requireAdmin: RequestHandler,
  service = new VaultMigrationService(new PgMigrationStore())) {
  const base = "/api/admin/vault-migrations";
  const handler = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res) => {
    res.set("Cache-Control", "no-store");
    void fn(req, res).catch((error) => res.status(error instanceof z.ZodError ? 400 : error instanceof BunnyError ? error.status : 502).json({
      message: error instanceof z.ZodError ? error.errors[0]?.message
        : error instanceof BunnyError ? error.message : "Migration could not finish. Retry safely; the existing replay is unchanged.",
    }));
  };
  const id = (req: Request) => z.string().uuid().parse(req.params.id);
  const review = z.object({ reviewed: z.literal(true) }).strict();
  app.get(base, requireAdmin, handler(async (_req, res) => res.json(await service.inventory())));
  app.post(`${base}/:id/inspect`, requireAdmin, handler(async (req, res) => res.json(await service.inspect(id(req)))));
  app.post(`${base}/:id/prepare`, requireAdmin, handler(async (req, res) => {
    const body = z.object({ collectionId: z.string().uuid(), sourceKind: z.enum(["vimeo", "original"]), reviewed: z.literal(true) }).strict().parse(req.body);
    res.json(await service.prepare(id(req), req.session.userId!, body.collectionId, body.sourceKind));
  }));
  app.post(`${base}/:id/transfer`, requireAdmin, handler(async (req, res) => res.status(202).json(await service.startTransfer(id(req)))));
  app.post(`${base}/:id/upload`, requireAdmin, handler(async (req, res) => {
    const body = z.object({ filetype: z.string().max(150), size: z.number().int().positive().max(20 * 1024 ** 3) }).strict().parse(req.body);
    res.json(await service.originalUpload(id(req), req.session.userId!, body.size));
  }));
  app.post(`${base}/:id/status`, requireAdmin, handler(async (req, res) => res.json(await service.status(id(req)))));
  app.post(`${base}/:id/verify`, requireAdmin, handler(async (req, res) => {
    z.object({ playbackConfirmed: z.literal(true) }).strict().parse(req.body);
    res.json(await service.verify(id(req), req.session.userId!));
  }));
  app.post(`${base}/:id/commit`, requireAdmin, handler(async (req, res) => {
    review.parse(req.body);
    res.json(await service.commit(id(req)));
  }));
}
