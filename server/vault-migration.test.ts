import test from "node:test";
import assert from "node:assert/strict";
import { BunnyError, BunnyStream } from "./bunny";
import { VaultMigrationService, vaultVideoProvider } from "./vault-migration";
import type { MigrationReplay, MigrationStore, VaultMigration } from "./vault-migration-store";
import { openVimeoMigrationSource, probeBunnyMigrationPlayback } from "./vault-migration-media";
import { bunnyEmbedUrl } from "../shared/bunny-video";

const replayId = "4738d277-8533-4844-8720-e130df14c2ad";
const videoId = "12345678-1111-4222-8333-123456789abc";
const collectionId = "aaaaaaaa-1111-4222-8333-123456789abc";
class MemoryStore implements MigrationStore {
  item: MigrationReplay = { id: replayId, title: "Existing replay", videoUrl: "https://player.vimeo.com/video/825310213?h=private" };
  row?: VaultMigration;
  locks = new Set<string>();
  writes = 0;
  async inventory() { return [{ ...this.item, migration: this.row || null }]; }
  async replay() { return { ...this.item }; }
  async get() { return this.row && { ...this.row }; }
  async insert(values: any) {
    this.row = { videoId: null, error: null, verifiedBy: null, verifiedAt: null, completedAt: null, createdAt: new Date(), updatedAt: new Date(), ...values };
    return { ...this.row! };
  }
  async save(_id: string, patch: Partial<VaultMigration>) {
    this.row = { ...this.row!, ...patch };
    return { ...this.row };
  }
  async exclusive<T>(id: string, work: () => Promise<T>) {
    if (this.locks.has(id)) throw new BunnyError("This migration is busy.", 409);
    this.locks.add(id);
    try { return await work(); } finally { this.locks.delete(id); }
  }
  async commit(row: VaultMigration) {
    if (this.item.videoUrl !== row.sourceUrl) throw new BunnyError("The replay video changed.", 409);
    this.item.videoUrl = bunnyEmbedUrl(row.libraryId, row.videoId!);
    this.writes++;
    return this.save(row.replayId, { state: "completed", completedAt: new Date() });
  }
}
function harness() {
  const store = new MemoryStore();
  const calls = { creates: 0, uploads: 0, probes: 0 };
  let status = 0;
  let uncertainCreate = false;
  let found = false;
  let uploadError = false;
  let probeError = false;
  let blocker: Promise<void> | undefined;
  const raw = () => ({ guid: videoId, title: `Vault migration ${replayId}`, status, length: status === 4 ? 600 : 0, videoLibraryId: 99, collectionId });
  const bunny = {
    libraryId: "99", collection: async () => ({ guid: collectionId, name: "Reviewed" }),
    createMigrationVideo: async () => { calls.creates++; if (uncertainCreate) throw new Error("timeout"); return raw(); },
    findMigrationVideo: async () => found ? raw() : undefined,
    rawVideo: async () => raw(),
    migrationUpload: () => ({ videoId }),
    uploadMigrationSource: async () => { calls.uploads++; await blocker; if (uploadError) throw new BunnyError("Transfer interrupted."); },
  } as unknown as BunnyStream;
  const source = async () => ({ link: "https://player.vimeo.com/progressive/file", kind: "original" as const, quality: "source", width: 2560, height: 1440, size: 500 });
  const service = new VaultMigrationService(store, () => bunny, source,
    async () => new Response(new Uint8Array([1, 2, 3])),
    async () => { calls.probes++; if (probeError) throw new BunnyError("Playback rejected."); });
  return {
    service, store, calls, bunny,
    setStatus(v: number) { status = v; }, uncertain() { uncertainCreate = true; },
    findTarget() { found = true; }, failUpload(v = true) { uploadError = v; },
    failProbe() { probeError = true; }, block(p: Promise<void>) { blocker = p; },
    prepare: (kind: "original" | "vimeo" = "vimeo") => service.prepare(replayId, "admin", collectionId, kind),
  };
}
async function settled(h: ReturnType<typeof harness>) {
  for (let i = 0; i < 100 && h.store.locks.size; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.store.locks.size, 0, "background copy should release its lock");
}

test("provider inventory accepts only real provider URLs and separates missing records", () => {
  assert.equal(vaultVideoProvider(null), "missing");
  assert.equal(vaultVideoProvider("https://vimeo.com.evil.test/12345"), "other");
  assert.equal(vaultVideoProvider("https://vimeo.com/12345"), "vimeo");
  assert.equal(vaultVideoProvider(bunnyEmbedUrl("99", videoId)), "bunny");
});
test("inspection is read-only and does not leak download links", async () => {
  const h = harness();
  const result = await h.service.inspect(replayId);
  assert.equal(result.available, true);
  assert.equal(result.kind, "original");
  assert.ok(!JSON.stringify(result).includes("progressive"));
  assert.equal(h.store.row, undefined);
  assert.equal(h.calls.creates, 0);
});
test("copy approval is persistent and idempotent; changing collection/source is blocked", async () => {
  const h = harness();
  const first = await h.prepare();
  assert.equal(first.sourceUrl, h.store.item.videoUrl);
  assert.equal((await h.prepare()).replayId, replayId);
  assert.equal(h.calls.creates, 0);
  await assert.rejects(h.prepare("original"), /already has a reviewed/);
  await assert.rejects(h.service.prepare(replayId, "admin", videoId, "vimeo"), /already has a reviewed/);
  assert.ok(!JSON.stringify(first).includes("progressive"));
});
test("copy never changes replay URL and same video ID is reused after interruption", async () => {
  const h = harness();
  await h.prepare();
  h.failUpload();
  await h.service.startTransfer(replayId);
  await settled(h);
  assert.equal(h.store.row?.state, "failed");
  assert.equal(h.calls.creates, 1);
  assert.ok(h.store.item.videoUrl?.includes("vimeo"));
  h.failUpload(false);
  await h.service.startTransfer(replayId);
  await settled(h);
  assert.equal(h.calls.creates, 1);
  assert.equal(h.calls.uploads, 2);
  assert.equal(h.store.row?.videoId, videoId);
  assert.equal(h.store.row?.state, "processing");
});
test("overlapping transfer requests cannot upload twice; status remains available", async () => {
  const h = harness();
  let release!: () => void;
  h.block(new Promise<void>((resolve) => { release = resolve; }));
  await h.prepare();
  await h.service.startTransfer(replayId);
  await assert.rejects(h.service.startTransfer(replayId), /busy/);
  assert.equal((await h.service.status(replayId))?.state, "uploading");
  assert.equal(h.calls.uploads, 1);
  release(); await settled(h);
});
test("uncertain create is reconciled without allocating another remote video", async () => {
  const h = harness();
  await h.prepare(); h.uncertain();
  await assert.rejects(h.service.startTransfer(replayId), /could not be confirmed/);
  assert.equal(h.store.row?.state, "allocating");
  await assert.rejects(h.service.startTransfer(replayId), /No second video/);
  assert.equal(h.calls.creates, 1);
  h.findTarget();
  await h.service.startTransfer(replayId); await settled(h);
  assert.equal(h.calls.creates, 1);
  assert.equal(h.store.row?.videoId, videoId);
});
test("server restart resumes an uploaded video from provider state, not a new upload", async () => {
  const h = harness();
  await h.prepare(); await h.service.startTransfer(replayId); await settled(h);
  h.setStatus(4);
  await h.service.startTransfer(replayId); await settled(h);
  assert.equal(h.store.row?.state, "ready");
  assert.equal(h.calls.creates, 1);
  assert.equal(h.calls.uploads, 1);
});
test("local original can allocate its first target, then resume only the same size", async () => {
  const h = harness();
  await h.prepare("original");
  const first = await h.service.originalUpload(replayId, "admin", 1000);
  const second = await h.service.originalUpload(replayId, "admin", 1000);
  assert.equal(first.videoId, second.videoId);
  assert.equal(h.calls.creates, 1);
  await assert.rejects(h.service.originalUpload(replayId, "admin", 2000), /same original file/);
});
test("a changed replay source prevents copying and any cutover", async () => {
  const h = harness();
  await h.prepare();
  h.store.item.videoUrl = "https://vimeo.com/99999999";
  await assert.rejects(h.service.startTransfer(replayId), /changed after approval/);
  assert.equal(h.calls.creates, 0);
});
test("ready is not verified; verification and cutover recheck media; repeat commit is idempotent", async () => {
  const h = harness();
  await h.prepare(); await h.service.startTransfer(replayId); await settled(h);
  await assert.rejects(h.service.verify(replayId, "reviewer"), /Wait for processing/);
  h.setStatus(4); await h.service.status(replayId);
  await assert.rejects(h.service.commit(replayId), /Verify playback/);
  await h.service.verify(replayId, "reviewer");
  assert.equal(h.store.row?.verifiedBy, "reviewer");
  assert.ok(h.store.item.videoUrl?.includes("vimeo"));
  await h.service.commit(replayId);
  await h.service.commit(replayId);
  assert.equal(h.store.writes, 1);
  assert.equal(h.calls.probes, 2);
  assert.equal(h.store.item.videoUrl, bunnyEmbedUrl("99", videoId));
  assert.equal((await h.service.inventory()).canRetireVimeoPicker, true);
});
test("failed playback or concurrent editing blocks switching a verified replay", async () => {
  for (const failure of ["probe", "edit", "encoding"]) {
    const h = harness(); await h.prepare();
    await h.service.startTransfer(replayId); await settled(h);
    h.setStatus(4); await h.service.status(replayId); await h.service.verify(replayId, "reviewer");
    if (failure === "probe") h.failProbe();
    if (failure === "edit") h.store.item.videoUrl = "https://vimeo.com/11111111";
    if (failure === "encoding") h.setStatus(3);
    await assert.rejects(h.service.commit(replayId));
    assert.equal(h.store.writes, 0);
  }
});
test("a remote failure invalidates old playback approval before reupload", async () => {
  const h = harness(); await h.prepare();
  await h.service.startTransfer(replayId); await settled(h);
  h.setStatus(4); await h.service.status(replayId); await h.service.verify(replayId, "reviewer");
  h.setStatus(5); await h.service.status(replayId);
  assert.equal(h.store.row?.verifiedAt, null);
  h.setStatus(4); await h.service.status(replayId);
  assert.equal(h.store.row?.state, "ready");
  await assert.rejects(h.service.commit(replayId), /Verify playback/);
});
test("HLS checks follow variant playlist and require a readable video segment", async () => {
  const bunny = {
    playData: async () => ({ videoPlaylistUrl: "https://test.b-cdn.net/master.m3u8" }),
    playback: () => ({ url: bunnyEmbedUrl("99", videoId) }),
  } as unknown as BunnyStream;
  const calls: string[] = [];
  const fetcher = (async (url: any, init: any) => {
    calls.push(String(url));
    assert.ok(init.headers.Referer.includes("mediadelivery.net"));
    return new Response(calls.length === 1 ? "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8"
      : calls.length === 2 ? "#EXTM3U\n#EXTINF:5\nsegment.ts" : new Uint8Array([1, 2, 3]));
  }) as typeof fetch;
  await probeBunnyMigrationPlayback(bunny, videoId, fetcher);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], "https://test.b-cdn.net/segment.ts");
});
test("media checks reject player shells, missing segments, DRM and unsafe destinations", async () => {
  const bunny = {
    playData: async () => ({ videoPlaylistUrl: "https://test.b-cdn.net/master.m3u8" }),
    playback: () => ({ url: bunnyEmbedUrl("99", videoId) }),
  } as unknown as BunnyStream;
  for (const body of ["<html>player</html>", "#EXTM3U\n"]) {
    await assert.rejects(probeBunnyMigrationPlayback(bunny, videoId, (async () => new Response(body)) as typeof fetch));
  }
  const unsafe = { ...bunny, playData: async () => ({ videoPlaylistUrl: "https://127.0.0.1/file" }) } as unknown as BunnyStream;
  await assert.rejects(probeBunnyMigrationPlayback(unsafe, videoId), /unsupported media address/);
  const drm = { ...bunny, playData: async () => ({ enableDRM: true }) } as unknown as BunnyStream;
  await assert.rejects(probeBunnyMigrationPlayback(drm, videoId), /non-DRM/);
});
test("Vimeo download follows only authorized provider redirects and refuses HTML", async () => {
  await assert.rejects(openVimeoMigrationSource("https://localhost/video"), /unsupported/);
  await assert.rejects(openVimeoMigrationSource("https://player.vimeo.com/file", (async () =>
    new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } })) as typeof fetch), /unsupported/);
  await assert.rejects(openVimeoMigrationSource("https://player.vimeo.com/file", (async () =>
    new Response("<html>denied</html>", { headers: { "content-type": "text/html" } })) as typeof fetch), /expired/);
});
