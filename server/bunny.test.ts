import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { BunnyStream, BunnyError } from "./bunny";
import { registerBunnyRoutes } from "./bunny-routes";
import { parseBunnyVideoUrl, bunnyEmbedUrl } from "../shared/bunny-video";

const VIDEO = "94f213ce-487e-4414-826f-c4e2ad38ac16";
const COLLECTION = "636e1b8d-5ad4-46c8-82e6-f9cc98d23a57";
const config = { libraryId: "12345", apiKey: "unit-test-key", tokenKey: "unit-test-token-key" };
const rawVideo = { guid: VIDEO, title: "Training", status: 4, videoLibraryId: 12345, length: 181, encodeProgress: 100, thumbnailUrl: "https://example.b-cdn.net/thumbnail.jpg" };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

test("renaming a Bunny video sends only its display title and surfaces rejected updates", async () => {
  const client = new BunnyStream(config, (async (url, init) => {
    assert.equal(new URL(String(url)).pathname, `/library/12345/videos/${VIDEO}`);
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(init!.body as string), { title: "Launch — Welcome to The Family" });
    return json({ success: true });
  }) as typeof fetch);
  await client.renameVideo(VIDEO, "Launch — Welcome to The Family");
  const rejected = new BunnyStream(config, (async () => json({ success: false })) as typeof fetch);
  await assert.rejects(rejected.renameVideo(VIDEO, "Launch — Welcome"), /could not update the video title/);
});

test("folder renaming changes only the exact name and rejects unsupported lengths", async () => {
  let requests = 0;
  const client = new BunnyStream(config, (async (url, init) => {
    requests++;
    assert.equal(new URL(String(url)).pathname, `/library/12345/collections/${COLLECTION}`);
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(init!.body as string), { name: "Launch" });
    return json({ success: true });
  }) as typeof fetch);
  await client.renameCollection(COLLECTION, "Launch");
  await assert.rejects(client.renameCollection(COLLECTION, "x".repeat(256)), /255/);
  assert.equal(requests, 1);
  const rejected = new BunnyStream(config, (async () => json({ success: false })) as typeof fetch);
  await assert.rejects(rejected.renameCollection(COLLECTION, "Launch"), /could not update the course folder/);
});

test("recognizes Bunny embed and play URLs, not malicious lookalikes", () => {
  assert.deepEqual(parseBunnyVideoUrl(bunnyEmbedUrl("12345", VIDEO)), { libraryId: "12345", videoId: VIDEO });
  assert.ok(parseBunnyVideoUrl(`https://iframe.mediadelivery.net/play/12345/${VIDEO}?t=40`));
  for (const value of [
    `https://player.mediadelivery.net.evil.test/embed/12345/${VIDEO}`,
    `http://player.mediadelivery.net/embed/12345/${VIDEO}`,
    `https://player.mediadelivery.net:999/embed/12345/${VIDEO}`,
    `https://attacker@player.mediadelivery.net/embed/12345/${VIDEO}`,
    "javascript:alert(1)", "https://vimeo.com/1234",
    "https://player.mediadelivery.net/embed/12345/not-a-guid",
  ]) assert.equal(parseBunnyVideoUrl(value), null, value);
});

test("upload authorization matches Bunny signature and keeps API key off response", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const client = new BunnyStream(config, (async (url, init) => {
    requests.push({ url: String(url), init });
    return json({ ...rawVideo, status: 0 });
  }) as typeof fetch);
  const result = await client.createUpload("admin1", "replay1", "New replay", COLLECTION);
  const expected = createHash("sha256").update(`${config.libraryId}${config.apiKey}${result.expires}${VIDEO}`).digest("hex");
  assert.equal(result.signature, expected);
  assert.equal(result.endpoint, "https://video.bunnycdn.com/tusupload");
  assert.equal(JSON.stringify(result).includes(config.apiKey), false);
  assert.equal((requests[0].init!.headers as Record<string, string>).AccessKey, config.apiKey);
  assert.deepEqual(JSON.parse(requests[0].init!.body as string), { title: "New replay", collectionId: COLLECTION });
  const resumed = await client.authorizeUpload("admin1", "replay1", VIDEO, result.uploadToken);
  assert.equal(resumed.videoId, VIDEO);
  await assert.rejects(client.authorizeUpload("admin2", "replay1", VIDEO, result.uploadToken), /cannot be resumed/);
  await assert.rejects(client.authorizeUpload("admin1", "other-replay", VIDEO, result.uploadToken), /cannot be resumed/);
  await assert.rejects(client.authorizeUpload("admin1", "replay1", VIDEO, result.uploadToken + "x"), /cannot be resumed/);
});

test("resume cannot overwrite a finished video", async () => {
  let status = 0;
  const client = new BunnyStream(config, (async () => json({ ...rawVideo, status })) as typeof fetch);
  const result = await client.createUpload("admin", "replay", "title");
  status = 4;
  await assert.rejects(client.authorizeUpload("admin", "replay", VIDEO, result.uploadToken), /already reached Bunny/);
});

test("playback URLs are signed with the separate token key", () => {
  const result = new BunnyStream(config).playback(VIDEO);
  const url = new URL(result.url);
  assert.equal(url.searchParams.get("token"), createHash("sha256").update(`${config.tokenKey}${VIDEO}${result.expires}`).digest("hex"));
  assert.equal(url.searchParams.get("autoplay"), "false");
  assert.equal(result.url.includes(config.apiKey), false);
  const noToken = new BunnyStream({ apiKey: config.apiKey, libraryId: config.libraryId }).playback(VIDEO);
  assert.equal(new URL(noToken.url).searchParams.has("token"), false);
});

test("video list pagination, search and collection stay scoped to configured library", async () => {
  let lastUrl = "";
  const client = new BunnyStream(config, (async (url) => {
    lastUrl = String(url);
    return json({ items: [rawVideo], totalItems: 49 });
  }) as typeof fetch);
  const result = await client.videos(2, COLLECTION, "Hello & welcome");
  assert.equal(result.hasMore, true);
  assert.equal(result.items[0].durationMinutes, 4);
  assert.equal(result.items[0].url, bunnyEmbedUrl("12345", VIDEO));
  const parsed = new URL(lastUrl);
  assert.equal(parsed.searchParams.get("search"), "Hello & welcome");
  assert.equal(parsed.searchParams.get("collection"), COLLECTION);
  assert.equal(parsed.pathname, "/library/12345/videos");
});

test("collection listing paginates and creation sends folder name", async () => {
  const requests: RequestInit[] = [];
  const client = new BunnyStream(config, (async (_url, init) => {
    requests.push(init!);
    return json(init?.method === "POST" ? { guid: COLLECTION, name: "Training Vault" } : { items: [{ guid: COLLECTION, name: "Training Vault" }], totalItems: 101 });
  }) as typeof fetch);
  assert.equal((await client.collections(1)).hasMore, true);
  assert.equal((await client.collections(2)).hasMore, false);
  assert.equal((await client.createCollection("Training Vault")).guid, COLLECTION);
  assert.deepEqual(JSON.parse(requests[2].body as string), { name: "Training Vault" });
});

test("migration allocation, reconciliation and streaming use a stable target rather than fetch-new-video", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const client = new BunnyStream(config, (async (url, init) => {
    requests.push({ url: String(url), init });
    if (init?.method === "PUT") return json({ success: true });
    if (String(url).includes("?")) return json({ items: [{ ...rawVideo, title: "Vault migration replay", collectionId: COLLECTION }], totalItems: 1 });
    return json({ ...rawVideo, collectionId: COLLECTION });
  }) as typeof fetch);
  await client.collection(COLLECTION);
  await client.createMigrationVideo("Vault migration replay", COLLECTION);
  assert.equal((await client.findMigrationVideo("Vault migration replay", COLLECTION))?.guid, VIDEO);
  await client.uploadMigrationSource(VIDEO, new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }), 1);
  const put = requests.at(-1)!;
  assert.equal(put.init?.method, "PUT");
  assert.equal(put.url, `https://video.bunnycdn.com/library/12345/videos/${VIDEO}`);
  assert.equal((put.init?.headers as any)["Content-Length"], "1");
  assert.equal((put.init as any).duplex, "half");
  assert.ok(requests.every((req) => !req.url.includes("/fetch")));
  assert.equal(JSON.stringify(client.migrationUpload("admin", "replay", VIDEO)).includes(config.apiKey), false);
});

test("transcription uses Bunny play-data HLS/original URLs without Vimeo", async () => {
  const client = new BunnyStream(config, (async (url) => json(String(url).includes("/play?")
    ? { videoPlaylistUrl: "https://example.b-cdn.net/playlist.m3u8?token=signed", thumbnailUrl: rawVideo.thumbnailUrl }
    : rawVideo)) as typeof fetch);
  const source = await client.transcriptSource(VIDEO);
  assert.match(source.link, /playlist\.m3u8/);
  assert.equal(source.durationMinutes, 181 / 60);
  assert.equal(source.thumbnailUrl, rawVideo.thumbnailUrl);
  assert.equal(source.referer, bunnyEmbedUrl("12345", VIDEO));
});

test("transcription rejects unfinished and DRM-protected videos", async () => {
  const unfinished = new BunnyStream(config, (async (url) => json(String(url).includes("/play?") ? {} : { ...rawVideo, status: 3 })) as typeof fetch);
  await assert.rejects(unfinished.transcriptSource(VIDEO), /finishes processing/);
  const drm = new BunnyStream(config, (async (url) => json(String(url).includes("/play?") ? { enableDRM: true } : rawVideo)) as typeof fetch);
  await assert.rejects(drm.transcriptSource(VIDEO), /DRM-protected/);
});

test("chapter edits sync names and time ranges, and deletion clears markers", async () => {
  const bodies: unknown[] = [];
  const client = new BunnyStream(config, (async (_url, init) => {
    if (init?.method === "POST") { bodies.push(JSON.parse(init.body as string)); return json({ success: true }); }
    return json(rawVideo);
  }) as typeof fetch);
  assert.equal(await client.syncChapters(VIDEO, [{ title: "Start", startSeconds: 0 }, { title: "Next", startSeconds: 45.9 }]), 2);
  assert.deepEqual(bodies[0], { chapters: [{ title: "Start", start: 0, end: 45 }, { title: "Next", start: 45, end: 181 }] });
  await client.syncChapters(VIDEO, []);
  assert.deepEqual(bodies[1], { chapters: [] });
});

test("provider failures are explicit and do not echo response bodies or secrets", async () => {
  for (const status of [401, 403, 404, 429, 500]) {
    const client = new BunnyStream(config, (async () => json({ message: config.apiKey }, status)) as typeof fetch);
    await assert.rejects(client.video(VIDEO), (error: unknown) =>
      error instanceof BunnyError && !error.message.includes(config.apiKey));
  }
  const timeout = new BunnyStream(config, (async () => { throw new Error("upstream private details"); }) as typeof fetch);
  await assert.rejects(timeout.video(VIDEO), /could not be reached/);
});

test("all integration routes reject anonymous and non-admin users", async () => {
  const app = express();
  app.use(express.json());
  let providerCalls = 0;
  registerBunnyRoutes(app, {
    requireAdmin: (req, res, next) => {
      if (!req.headers.authorization) return void res.status(401).json({ message: "Authentication required" });
      if (req.headers.authorization !== "admin") return void res.status(403).json({ message: "Admin access required" });
      (req as any).session = { userId: "admin1" };
      next();
    },
    getReplay: async (id) => id === "existing" ? { id, videoUrl: null } : undefined,
    getPublishedReplay: async () => undefined,
    client: () => { providerCalls++; return new BunnyStream(config, (async (input) =>
      json(String(input).includes("/collections") ? { items: [], totalItems: 0 } : rawVideo)) as typeof fetch); },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const authorization of [undefined, "member"]) {
      for (const [path, method] of [
        ["/api/admin/bunny/config", "GET"], ["/api/admin/bunny/collections", "GET"],
        ["/api/admin/bunny/collections", "POST"], ["/api/admin/bunny/videos", "GET"],
        [`/api/admin/bunny/videos/${VIDEO}`, "GET"], [`/api/admin/bunny/videos/${VIDEO}/playback`, "GET"],
        ["/api/admin/training-replays/existing/bunny-upload", "POST"],
        ["/api/admin/training-replays/existing/bunny-archive", "POST"],
        [`/api/admin/training-replays/existing/bunny-upload/${VIDEO}/authorize`, "POST"],
        ["/api/training/replays/training/bunny-playback", "GET"],
      ]) {
        const result = await fetch(`${base}${path}`, { method, headers: authorization ? { authorization } : {} });
        assert.equal(result.status, authorization ? 403 : 401, `${method} ${path}`);
      }
    }
    assert.equal(providerCalls, 0);
    const adminRequest = (path: string, body?: unknown) => fetch(`${base}${path}`, {
      method: body ? "POST" : "GET", headers: { authorization: "admin", "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal((await adminRequest("/api/admin/bunny/videos?page=-1")).status, 400);
    assert.equal((await adminRequest("/api/admin/bunny/videos/not-a-uuid")).status, 400);
    assert.equal((await adminRequest("/api/admin/bunny/collections", { name: "" })).status, 400);
    assert.equal((await adminRequest("/api/admin/training-replays/existing/bunny-upload", { title: "Video", filetype: "video/mp4", size: 21 * 1024 ** 3 })).status, 400);
    assert.equal((await adminRequest("/api/admin/training-replays/missing/bunny-upload", { title: "Video", filetype: "video/mp4", size: 1024 })).status, 404);
    const created = await adminRequest("/api/admin/training-replays/existing/bunny-upload", { title: "Video", filetype: "video/mp4", size: 1024 });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).videoId, VIDEO);
    const playback = await adminRequest(`/api/admin/bunny/videos/${VIDEO}/playback`);
    assert.equal(playback.status, 200);
    assert.equal(playback.headers.get("cache-control"), "no-store");
    assert.match((await playback.json()).url, /token=/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
