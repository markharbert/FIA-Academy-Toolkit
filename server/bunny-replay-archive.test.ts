import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { archiveReplayBunnyVideo, hasOtherBunnyReferences } from "./bunny-replay-archive";
import { BunnyStream } from "./bunny";
import { withBunnyAttachmentLock } from "./bunny-attachment-lock";
import { registerBunnyRoutes } from "./bunny-routes";
import { pool } from "./db";
import pg from "pg";

const id = "11111111-1111-4111-8111-111111111111";
const folder = "22222222-2222-4222-8222-222222222222";
const url = `https://player.mediadelivery.net/embed/123/${id}`;
const inlineLock = async <T>(work: () => Promise<T>) => work();
function fixture() {
  let current = { id: "replay", title: "Welcome", videoUrl: url, status: "published" };
  const calls: string[] = [];
  const video = { guid: id, title: "Welcome", status: 4, length: 100, videoLibraryId: 123, collectionId: "active" };
  const deps = {
    lock: inlineLock,
    getReplay: async () => current,
    references: async () => false,
    detach: async (_id: string, expected: string) => {
      calls.push("detach");
      assert.equal(expected, url);
      current = { ...current, videoUrl: "", status: "draft" };
      return current;
    },
    client: () => ({
      libraryId: "123", rawVideo: async () => video,
      deletedCollection: async (create?: boolean) => { assert.equal(create, true); return { guid: folder, name: "Deleted" }; },
      moveVideo: async (videoId: string, target: string) => {
        assert.equal(videoId, id); assert.equal(target, folder);
        calls.push("move"); video.collectionId = folder;
      },
    }),
  };
  return { deps, calls, video };
}

test("archive moves only the attached recording before clearing its replay", async () => {
  const f = fixture();
  const result = await archiveReplayBunnyVideo("replay", url, f.deps);
  assert.deepEqual(f.calls, ["move", "detach"]);
  assert.equal(result.collectionName, "Deleted");
  assert.equal(result.replay.title, "Welcome");
  assert.equal(result.replay.status, "draft");
});

test("stale links, a missing replay, foreign libraries and shared recordings cannot move", async () => {
  const f = fixture();
  await assert.rejects(archiveReplayBunnyVideo("replay", `${url}?changed=1`, f.deps), /changed/);
  await assert.rejects(archiveReplayBunnyVideo("replay", url, { ...f.deps, getReplay: async () => undefined }), /not found/);
  await assert.rejects(archiveReplayBunnyVideo("replay", url, { ...f.deps, client: () => ({ ...f.deps.client(), libraryId: "999" }) }), /configured/);
  await assert.rejects(archiveReplayBunnyVideo("replay", url, { ...f.deps, references: async () => true }), /Another replay/);
  assert.deepEqual(f.calls, []);
});

test("a provider failure never clears the replay, and an uncertain local save can be retried", async () => {
  const f = fixture();
  await assert.rejects(archiveReplayBunnyVideo("replay", url, { ...f.deps,
    client: () => ({ ...f.deps.client(), moveVideo: async () => { throw new Error("timeout"); } }),
  }), /timeout/);
  assert.deepEqual(f.calls, []);
  await assert.rejects(archiveReplayBunnyVideo("replay", url, { ...f.deps,
    detach: async () => { throw new Error("database unavailable"); },
  }), /in Bunny's Deleted collection/);
  assert.deepEqual(f.calls, ["move"]);
  await archiveReplayBunnyVideo("replay", url, f.deps);
  assert.deepEqual(f.calls, ["move", "detach"]); // Retry does not move or duplicate the recording.
});

test("a changed row cannot be overwritten after the Bunny move", async () => {
  const f = fixture();
  await assert.rejects(archiveReplayBunnyVideo("replay", url, { ...f.deps, detach: async () => undefined }), /replay changed/);
});

test("Bunny uses a collection update, never DELETE, and rejects archived selections", async () => {
  const requests: { method: string; body?: string }[] = [];
  const bunny = new BunnyStream({ apiKey: "test-only", libraryId: "123" }, (async (input, init) => {
    requests.push({ method: init?.method || "GET", body: init?.body as string | undefined });
    const path = String(input);
    if (init?.method === "POST") return Response.json({ success: true });
    if (path.includes("/collections")) return Response.json({ items: [{ guid: folder, name: "Deleted" }], totalItems: 1 });
    return Response.json({ guid: id, status: 4, collectionId: folder });
  }) as typeof fetch);
  await bunny.moveVideo(id, folder);
  assert.deepEqual(JSON.parse(requests[0].body!), { collectionId: folder });
  await assert.rejects(bunny.selectableVideo(id), /in Deleted/);
  assert.ok(requests.every(request => request.method !== "DELETE"));
});

test("Bunny creates Deleted once and reuses the collection on later moves", async () => {
  let created = 0;
  const bunny = new BunnyStream({ apiKey: "test-only", libraryId: "123" }, (async (_input, init) => {
    if (init?.method === "POST") {
      assert.deepEqual(JSON.parse(init.body as string), { name: "Deleted" });
      created++;
      return Response.json({ guid: folder, name: "Deleted" });
    }
    return Response.json({ items: created ? [{ guid: folder, name: "Deleted" }] : [], totalItems: created });
  }) as typeof fetch);
  assert.equal((await bunny.deletedCollection(true))?.guid, folder);
  assert.equal((await bunny.deletedCollection(true))?.guid, folder);
  assert.equal(created, 1);
});

test("normal browsing and upload routes exclude the archive", async (t) => {
  const app = express(); app.use(express.json());
  const activeFolder = "33333333-3333-4333-8333-333333333333";
  registerBunnyRoutes(app, {
    requireAdmin: (_req, _res, next) => next(),
    getReplay: async () => ({ id: "replay", videoUrl: url }), getPublishedReplay: async () => undefined,
    client: () => ({
      collections: async () => ({ items: [{ guid: folder, name: "Deleted" }, { guid: activeFolder, name: "Training" }], hasMore: false }),
      deletedCollection: async () => ({ guid: folder, name: "Deleted" }),
      videos: async () => ({ items: [{ guid: id, collectionId: folder }, { guid: "active", collectionId: activeFolder }], hasMore: false }),
      video: async () => ({ guid: id, collectionId: folder }),
    }) as unknown as BunnyStream,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.deepEqual((await (await fetch(`${base}/api/admin/bunny/collections`)).json()).items.map((item: { name: string }) => item.name), ["Training"]);
  assert.deepEqual((await (await fetch(`${base}/api/admin/bunny/videos`)).json()).items.map((item: { guid: string }) => item.guid), ["active"]);
  assert.equal((await fetch(`${base}/api/admin/bunny/videos/${id}`)).status, 409);
  const upload = await fetch(`${base}/api/admin/training-replays/replay/bunny-upload`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Replacement", collectionId: folder, filetype: "video/mp4", size: 1000 }),
  });
  assert.equal(upload.status, 409);
});

test("archive API requires admin access and the exact typed confirmation", async (t) => {
  let calls = 0;
  const app = express();
  app.use(express.json());
  registerBunnyRoutes(app, {
    requireAdmin: (req, res, next) => {
      const role = req.header("x-test-role");
      if (!role) { res.sendStatus(401); return; }
      if (role !== "admin") { res.sendStatus(403); return; }
      next();
    },
    getReplay: async () => ({ id: "replay", videoUrl: url }),
    getPublishedReplay: async () => undefined,
    archiveReplay: async (replayId, expected) => { calls++; assert.equal(replayId, "replay"); assert.equal(expected, url); return { ok: true }; },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/training-replays/replay/bunny-archive`;
  const send = (body: unknown, role?: string) => fetch(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json", ...(role ? { "x-test-role": role } : {}) }, body: JSON.stringify(body),
  });
  assert.equal((await send({ videoUrl: url, confirmation: "move" })).status, 401);
  assert.equal((await send({ videoUrl: url, confirmation: "move" }, "member")).status, 403);
  assert.equal((await send({ videoUrl: url }, "admin")).status, 400);
  assert.equal((await send({ videoUrl: url, confirmation: "delete" }, "admin")).status, 400);
  assert.equal(calls, 0);
  assert.equal((await send({ videoUrl: url, confirmation: "move" }, "admin")).status, 200);
  assert.equal(calls, 1);
});

test("shared-reference SQL detects replays, course lessons and active imports without changing real rows", async () => {
  // Temporary tables shadow the real tables only on this disposable connection.
  const client = await pool.connect();
  try {
    await client.query(`CREATE TEMP TABLE training_replays(id text, video_url text);
      CREATE TEMP TABLE course_lessons(video_url text);
      CREATE TEMP TABLE course_video_migrations(library_id text,bunny_id text,status text)`);
    await client.query("INSERT INTO training_replays VALUES ('replay',$1)", [url]);
    assert.equal(await hasOtherBunnyReferences("replay", "123", id, client), false);
    await client.query("INSERT INTO training_replays VALUES ('another',$1)", [url]);
    assert.equal(await hasOtherBunnyReferences("replay", "123", id, client), true);
    await client.query("DELETE FROM training_replays WHERE id='another'");
    await client.query("INSERT INTO course_lessons VALUES ($1)", [url.replace("/embed/", "/play/")]);
    assert.equal(await hasOtherBunnyReferences("replay", "123", id, client), true);
    await client.query("DELETE FROM course_lessons");
    await client.query("INSERT INTO course_video_migrations VALUES ('123',$1,'processing')", [id]);
    assert.equal(await hasOtherBunnyReferences("replay", "123", id, client), true);
  } finally { client.release(true); }
});

test("the database lock serializes overlapping changes without reserving waiting connections", async () => {
  const order: string[] = [];
  let entered!: () => void;
  const start = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const first = withBunnyAttachmentLock(async () => { order.push("archive"); entered(); await gate; });
  await start;
  const second = withBunnyAttachmentLock(async () => { order.push("attachment"); });
  try {
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(order, ["archive"]);
  } finally { finish(); }
  await Promise.all([first, second]);
  assert.deepEqual(order, ["archive", "attachment"]);
});

test("more overlapping video changes than pool slots cannot block protected or unrelated queries", { timeout: 5000 }, async () => {
  const connectionPool = new pg.Pool({ ...pool.options, max: 10, connectionTimeoutMillis: 500 });
  let entered!: () => void, finish!: () => void;
  const start = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  try {
    const owner = withBunnyAttachmentLock(async () => {
      entered();
      await gate;
      // Real protected handlers query through the pool, not the lock client.
      return connectionPool.query("SELECT 1 AS available");
    }, connectionPool);
    await start;
    let completed = 0;
    const overlapping = Array.from({ length: 20 }, () =>
      withBunnyAttachmentLock(async () => {
        const result = await connectionPool.query("SELECT 1 AS available");
        assert.equal(result.rows[0].available, 1);
        completed++;
      }, connectionPool));
    const unrelated = connectionPool.query("SELECT 1 AS available");
    try {
      assert.equal((await unrelated).rows[0].available, 1);
    } finally { finish(); }
    await Promise.all(overlapping);
    assert.equal(completed, 20);
    assert.equal((await owner).rows[0].available, 1);
    assert.equal((await unrelated).rows[0].available, 1);
    assert.equal(await withBunnyAttachmentLock(async () => "released", connectionPool), "released");
  } finally {
    finish?.();
    await connectionPool.end();
  }
});
