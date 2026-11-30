import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { BunnyStream, type BunnyRawVideo } from "../../server/bunny";
import { registerBunnyRoutes } from "../../server/bunny-routes";

// Entirely in-memory provider: never uses Bunny credentials or makes a Bunny request.
const config = { libraryId: "12345", apiKey: "disposable-browser-fixture-key" };
export async function createUploadFixture(appOrigin: string) {
  const videos = new Map<string, BunnyRawVideo>();
  const transfers = new Map<string, { videoId: string; offset: number; size: number; metadata: string }>();
  const tusCalls: Array<{ method: string; videoId: string; offset: number; signature: string; expires: number }> = [];
  const authorizations: Array<{ actor: string; replay: string; videoId: string; token: string; status: number }> = [];
  const expiredSignatures = new Set<string>();
  let creates = 0;
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://video.bunnycdn.com");
    const tail = url.pathname.replace(`/library/${config.libraryId}`, "");
    const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
    if (tail === "/collections") return json({ items: [], totalItems: 0 });
    if (tail === "/videos" && init?.method === "POST") {
      const { title, collectionId } = JSON.parse(String(init.body));
      const video = { guid: randomUUID(), title, collectionId, status: 0, length: 0, videoLibraryId: 12345 };
      videos.set(video.guid, video);
      creates++;
      return json(video);
    }
    if (tail === "/videos") return json({ items: [...videos.values()], totalItems: videos.size });
    const video = videos.get(tail.split("/")[2]);
    assert.ok(video, `Unknown fixture video: ${tail}`);
    return json(video);
  };
  const bunny = new BunnyStream(config, providerFetch);
  // Use production signing/claim code; only substitute the transfer destination.
  const transferCredentials = (value: Awaited<ReturnType<BunnyStream["createUpload"]>>) => ({
    ...value, endpoint: `${appOrigin}/__bunny_tus`,
  });
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => {
    // Delegate EVERY fixture request to the real application's admin guard.
    // Cookies originate from normal UI login, never from fabricated sessions.
    try {
      const headers = { cookie: req.headers.cookie || "" };
      const allowed = await fetch(`${appOrigin}/api/admin/bunny/config`, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
      if (!allowed.ok) return void res.status(allowed.status).json({ message: "Authentication required" });
      const me = await fetch(`${appOrigin}/api/auth/me`, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
      const { user } = await me.json();
      if (!me.ok || !user?.isAdmin || user.isDisabled) return void res.status(403).json({ message: "Admin access required" });
      (req as any).session = { userId: user.id };
      next();
    } catch (error) { next(error); }
  });
  // Record the actual authorization response as well as the submitted claim.
  app.use((req, res, next) => {
    if (req.path.endsWith("/authorize")) {
      res.on("finish", () => {
        const parts = req.path.split("/");
        authorizations.push({ actor: (req as any).session.userId, replay: parts[4], videoId: parts[6], token: req.body.uploadToken, status: res.statusCode });
      });
    }
    next();
  });
  app.get("/api/admin/bunny/config", (_req, res) => res.json({ configured: true, missing: [] }));
  registerBunnyRoutes(app, {
    requireAdmin: (_req, _res, next) => next(), // real application guard already ran above
    getReplay: async (id) => ["replay-a", "replay-b"].includes(id) ? { id, videoUrl: "unchanged" } : undefined,
    getPublishedReplay: async () => undefined,
    client: () => {
      // Preserve real methods and real claim verification, overriding only endpoint.
      const client = Object.create(bunny) as BunnyStream;
      client.createUpload = async (...args) => transferCredentials(await bunny.createUpload(...args));
      client.authorizeUpload = async (...args) => transferCredentials(await bunny.authorizeUpload(...args));
      return client;
    },
  });
  app.all(["/__bunny_tus", "/__bunny_tus/:id"], express.raw({ type: "application/offset+octet-stream", limit: "4mb" }), async (req, res) => {
    res.setHeader("Tus-Resumable", "1.0.0");
    const videoId = req.header("VideoId") || "";
    const expires = Number(req.header("AuthorizationExpire"));
    const signature = req.header("AuthorizationSignature") || "";
    const expected = createHash("sha256").update(`${config.libraryId}${config.apiKey}${expires}${videoId}`).digest("hex");
    tusCalls.push({ method: req.method, videoId, offset: Number(req.header("Upload-Offset") || 0), signature, expires });
    if (expiredSignatures.has(signature) || expires <= Date.now() / 1000 || signature !== expected || req.header("LibraryId") !== config.libraryId) {
      return void res.status(403).end();
    }
    const video = videos.get(videoId);
    assert.ok(video);
    assert.equal(video.status, 0, "No transfer may overwrite an encoding, failed or completed video");
    if (req.method === "POST") {
      const id = randomUUID();
      transfers.set(id, { videoId, offset: 0, size: Number(req.header("Upload-Length")), metadata: req.header("Upload-Metadata") || "" });
      return void res.status(201).setHeader("Location", `${appOrigin}/__bunny_tus/${id}`).end();
    }
    const transfer = transfers.get(req.params.id);
    assert.ok(transfer, "TUS resource must already exist");
    assert.equal(transfer.videoId, videoId, "TUS URL must match VideoId");
    if (req.method === "HEAD") {
      return void res.status(200).set({ "Upload-Offset": String(transfer.offset), "Upload-Length": String(transfer.size), "Upload-Metadata": transfer.metadata }).end();
    }
    assert.equal(req.method, "PATCH", "Never delete a provider video to pause or resume");
    assert.equal(Number(req.header("Upload-Offset")), transfer.offset);
    // Small accepted chunks ensure a real, nonzero server offset before interruption.
    await new Promise((resolve) => setTimeout(resolve, 120));
    transfer.offset += req.body.length;
    assert.ok(transfer.offset <= transfer.size);
    if (transfer.offset === transfer.size) video.status = 2;
    res.status(204).setHeader("Upload-Offset", String(transfer.offset)).end();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    videos, transfers, tusCalls, authorizations,
    get creates() { return creates; },
    expireAuthorization(signature: string) { expiredSignatures.add(signature); },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      // Node's fetch pool can retain idle fixture sockets after Chromium closes.
      server.closeAllConnections();
    }),
  };
}
