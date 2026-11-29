import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createSHA256 } from "hash-wasm";
import { BunnyError, BunnyStream, type BunnyRawVideo } from "./bunny";
import { prepareBunnyUpload, renewBunnyUpload, uploadMarker, BunnyReviewRequired } from "./bunny-upload-dedup";
import { hashBunnyOriginal, validateBunnyOriginalUrl } from "./bunny-fingerprint-worker";
import { pool } from "./db";

const ID = "11111111-1111-4111-8111-111111111111", OWNER = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(64), libraryId = "test-library";
async function fixture() {
  const connection = await pool.connect();
  await connection.query(`CREATE TEMP TABLE bunny_video_fingerprints (LIKE public.bunny_video_fingerprints INCLUDING ALL);
    CREATE TEMP TABLE bunny_upload_reservations (LIKE public.bunny_upload_reservations INCLUDING ALL)`);
  const videos: BunnyRawVideo[] = [];
  let creates = 0, timeout = false;
  const fake = {
    libraryId,
    catalog: async () => [...videos],
    deletedCollection: async () => ({ guid: "deleted", name: "Deleted" }),
    rawVideo: async (id: string) => videos.find(video => video.guid === id)!,
    createUpload: async (_actor: string, _replay: string, title: string) => {
      creates++;
      videos.push({ guid: ID, title, status: 0, length: 1, videoLibraryId: 1 });
      if (timeout) throw new Error("network timeout after acceptance");
      return { videoId: ID };
    },
    stampFingerprint: async (video: BunnyRawVideo, hash: string) => { video.metaTags = [{ property: "fia_file_sha256", value: hash }]; },
    renameVideo: async (id: string, title: string) => { videos.find(video => video.guid === id)!.title = title; },
    publicVideo: (video: BunnyRawVideo) => ({ ...video, url: `https://player.mediadelivery.net/embed/1/${video.guid}` }),
    uploadCredentials: (_actor: string, _replay: string, videoId: string) => ({ videoId, uploadToken: "test" }),
  };
  const input = { title: "Welcome", size: 100, sha256: SHA, owner: OWNER };
  const prepare = (overrides = {}) => prepareBunnyUpload("admin", "replay", { ...input, ...overrides }, fake as unknown as BunnyStream, connection);
  return { connection, videos, prepare, fake, get creates() { return creates; }, setTimeout() { timeout = true; } };
}

test("simultaneous requests and retries create exactly one Bunny object", async () => {
  const f = await fixture();
  try {
    const [one, two] = await Promise.all([f.prepare(), f.prepare({ title: "A renamed copy" })]);
    assert.equal(one.kind, "upload"); assert.equal(two.kind, "upload");
    assert.equal(f.creates, 1);
    f.videos[0].status = 4;
    const reused = await f.prepare({ title: "Another replay" });
    assert.equal(reused.kind, "existing"); assert.equal(f.creates, 1);
  } finally { f.connection.release(true); }
});

test("an uncertain accepted request is reconciled by its permanent marker, not retried as a creation", async () => {
  const f = await fixture();
  try {
    f.setTimeout();
    await assert.rejects(f.prepare(), /reservation was saved/);
    assert.equal(f.videos[0].title, uploadMarker(SHA));
    assert.equal((await f.prepare()).kind, "upload");
    assert.equal(f.creates, 1);
  } finally { f.connection.release(true); }
});

test("unknown acceptance without a catalog match fails closed", async () => {
  const f = await fixture();
  try {
    await f.connection.query("INSERT INTO bunny_upload_reservations(library_id,sha256,byte_size,owner) VALUES($1,$2,100,$3)", [libraryId, SHA, OWNER]);
    await assert.rejects(f.prepare(), /uncertain result/);
    assert.equal(f.creates, 0);
  } finally { f.connection.release(true); }
});

test("existing legacy fingerprints, processing videos and archived matches never create a copy", async () => {
  const f = await fixture();
  try {
    f.videos.push({ guid: ID, title: "An older import", status: 4, length: 1, videoLibraryId: 1 });
    await f.connection.query(`INSERT INTO bunny_video_fingerprints(library_id,video_id,title,sha256,status)
      VALUES($1,$2,'Older import',$3,'verified')`, [libraryId, ID, SHA]);
    assert.equal((await f.prepare()).kind, "existing");
    f.videos[0].status = 3;
    assert.equal((await f.prepare()).kind, "processing");
    f.videos[0].collectionId = "deleted";
    await assert.rejects(f.prepare(), /already exists in Deleted/);
    assert.equal(f.creates, 0);
  } finally { f.connection.release(true); }
});

test("unverified legacy recordings require explicit review and that cannot bypass known matches", async () => {
  const f = await fixture();
  try {
    f.videos.push({ guid: "legacy", title: "Old training", status: 4, length: 1, videoLibraryId: 1 });
    await assert.rejects(f.prepare(), error => error instanceof BunnyReviewRequired && error.total === 1);
    assert.equal(f.creates, 0);
    assert.equal((await f.prepare({ reviewedVideoIds: ["legacy"] })).kind, "upload");
    assert.equal(f.creates, 1);
    f.videos.find(v => v.guid === ID)!.status = 4;
    assert.equal((await f.prepare({ reviewedVideoIds: ["legacy"] })).kind, "existing");
    assert.equal(f.creates, 1);
  } finally { f.connection.release(true); }
});

test("another active browser cannot take over a file upload or heartbeat lease", async () => {
  const f = await fixture();
  try {
    await f.prepare();
    await assert.rejects(f.prepare({ owner: ID }), /another browser/);
    await assert.rejects(renewBunnyUpload(libraryId, ID, SHA, ID, undefined, f.connection), /elsewhere/);
    await renewBunnyUpload(libraryId, ID, SHA, OWNER, "https://video.bunnycdn.com/tusupload/resource", f.connection);
    await assert.rejects(renewBunnyUpload(libraryId, ID, SHA, OWNER, "https://attacker.test/tusupload/resource", f.connection), /Invalid/);
    await f.connection.query("UPDATE bunny_upload_reservations SET lease_until=now()-interval '1 minute'");
    const resumed = await f.prepare({ owner: ID });
    assert.equal(resumed.kind, "upload");
    assert.equal(resumed.kind === "upload" && resumed.uploadUrl, "https://video.bunnycdn.com/tusupload/resource");
    assert.equal(f.creates, 1);
  } finally { f.connection.release(true); }
});

test("a provider catalog failure cannot be mistaken for an empty library", async () => {
  const f = await fixture();
  try {
    f.fake.catalog = async () => { throw new BunnyError("catalog unavailable"); };
    await assert.rejects(f.prepare(), /catalog unavailable/); assert.equal(f.creates, 0);
  } finally { f.connection.release(true); }
});

test("original scanning hashes exact bytes and safely resumes saved state", async () => {
  const bytes = Buffer.from("hello world"), expected = createHash("sha256").update(bytes).digest("hex");
  const hash = await createSHA256(); hash.update(bytes.subarray(0, 5));
  const resumed = await hashBunnyOriginal({
    url: "https://vz-example.b-cdn.net/original", referer: "https://player.mediadelivery.net",
    bytes: 5, state: Buffer.from(hash.save()).toString("base64"), etag: '"one"', checkpoint: async () => {},
  }, (async (_url, options) => {
    assert.equal((options?.headers as Record<string, string>).Range, "bytes=5-");
    return new Response(bytes.subarray(5), { status: 206, headers: { etag: '"one"', "content-range": "bytes 5-10/11" } });
  }) as typeof fetch);
  assert.equal(resumed.sha256, expected); assert.equal(resumed.bytes, 11);
  const restarted = await hashBunnyOriginal({
    url: "https://vz-example.b-cdn.net/original", referer: "", bytes: 5,
    state: Buffer.from(hash.save()).toString("base64"), etag: '"one"', checkpoint: async () => {},
  }, (async () => new Response(bytes, { headers: { etag: '"two"' } })) as typeof fetch);
  assert.equal(restarted.sha256, expected);
});

test("an invalid range, private URL or missing original cannot produce a trusted fingerprint", async () => {
  assert.throws(() => validateBunnyOriginalUrl("http://127.0.0.1/internal"));
  assert.throws(() => validateBunnyOriginalUrl("https://evil.test/private"));
  const input = { url: "https://vz-example.b-cdn.net/original", referer: "", bytes: 0, checkpoint: async () => {} };
  await assert.rejects(hashBunnyOriginal(input, (async () => new Response("x", { status: 206, headers: { "content-range": "bytes 3-3/4" } })) as typeof fetch), /inconsistent/);
  await assert.rejects(hashBunnyOriginal(input, (async () => new Response(null, { status: 404 })) as typeof fetch), /could not be read/);
  await assert.rejects(hashBunnyOriginal(input, (async () => new Response("x", { headers: { "content-length": "8" } })) as typeof fetch), /incomplete/);
});
