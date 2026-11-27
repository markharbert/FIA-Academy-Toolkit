import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { registerCourseBunnyRoutes } from "./course-bunny-routes";

test("Vimeo restoration is unavailable even to admins", async () => {
  const app = express();
  registerCourseBunnyRoutes(app, (_req, _res, next) => next());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/courses/course/bunny-migration/lesson/restore`, { method: "POST" });
    assert.equal(response.status, 410);
    assert.match((await response.json()).message, /no longer supported/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("every course migration and playback endpoint rejects guests and non-admin members", async () => {
  const app = express();
  app.use(express.json());
  registerCourseBunnyRoutes(app, (req, res) => {
    res.status(req.headers.authorization ? 403 : 401).json({ message: "Admin access required" });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const authorization of [undefined, "member"]) {
      for (const [path, method] of [
        ["/api/admin/courses/course/bunny-migration", "GET"],
        ["/api/admin/courses/course/bunny-migration", "POST"],
        ["/api/admin/courses/course/bunny-migration/advance", "POST"],
        ["/api/admin/courses/course/bunny-migration/lesson/retry", "POST"],
        ["/api/admin/courses/course/bunny-migration/lesson/retry-transcript", "POST"],
        ["/api/admin/courses/course/bunny-migration/lesson/restore", "POST"],
        ["/api/training/lessons/lesson/bunny-playback", "GET"],
      ]) {
        const response = await fetch(`${base}${path}`, { method, headers: authorization ? { authorization } : {} });
        assert.equal(response.status, authorization ? 403 : 401, `${method} ${path}`);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
