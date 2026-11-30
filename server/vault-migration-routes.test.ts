import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { registerVaultMigrationRoutes } from "./vault-migration-routes";
import type { VaultMigrationService } from "./vault-migration";

test("every migration endpoint requires an admin; approvals and IDs are validated", async () => {
  const app = express();
  app.use(express.json());
  let calls = 0;
  const service = new Proxy({}, { get: (_target, key) => async () => { calls++; return { action: key }; } }) as VaultMigrationService;
  registerVaultMigrationRoutes(app, (req, res, next) => {
    if (!req.headers.authorization) return void res.status(401).json({});
    if (req.headers.authorization !== "admin") return void res.status(403).json({});
    (req as any).session = { userId: "test-admin" };
    next();
  }, service);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/vault-migrations`;
  const id = "4738d277-8533-4844-8720-e130df14c2ad";
  const actions = ["inspect", "prepare", "transfer", "upload", "status", "verify", "commit"];
  try {
    for (const authorization of [undefined, "member"]) {
      for (const action of ["", ...actions]) {
        const response = await fetch(action ? `${base}/${id}/${action}` : base, {
          method: action ? "POST" : "GET", headers: authorization ? { authorization } : {},
        });
        assert.equal(response.status, authorization ? 403 : 401);
      }
    }
    assert.equal(calls, 0);
    for (const [action, body] of [
      ["prepare", { collectionId: id, sourceKind: "vimeo", reviewed: false }],
      ["prepare", { collectionId: "invalid", sourceKind: "vimeo", reviewed: true }],
      ["prepare", { collectionId: id, sourceKind: "arbitrary-url", reviewed: true }],
      ["upload", { filetype: "video/mp4", size: 21 * 1024 ** 3 }],
      ["verify", { playbackConfirmed: false }],
      ["commit", {}],
    ] as const) {
      const response = await fetch(`${base}/${id}/${action}`, {
        method: "POST", headers: { authorization: "admin", "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, action);
    }
    assert.equal(calls, 0);
    const response = await fetch(`${base}/${id}/commit`, {
      method: "POST", headers: { authorization: "admin", "Content-Type": "application/json" }, body: JSON.stringify({ reviewed: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
});
