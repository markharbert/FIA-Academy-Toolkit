import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import { BunnyStream } from "./bunny";
import { captionLanguage, transcriptWebVtt } from "./bunny-captions";
import { captionSourceFingerprint, captionTableSql, registerBunnyCaptionRoutes, syncBunnyCaptionVideo } from "./bunny-caption-worker";
import { pool } from "./db";

after(() => pool.end());
const videoId = "11111111-1111-4111-8111-111111111111";
const url = `https://player.mediadelivery.net/embed/123/${videoId}`;
const config = { apiKey: "test-private-key", libraryId: "123", tokenKey: "test-playback-key" };
const cues = [{ startSeconds: 0.125, text: "Hello <world> & everyone" }, { startSeconds: 3, text: "Second phrase" }];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("WebVTT has millisecond precision, next-cue ends and final duration", () => {
  const copy = structuredClone(cues);
  const vtt = transcriptWebVtt(cues, 6.875);
  assert.equal(vtt, "WEBVTT\n\n1\n00:00:00.125 --> 00:00:03.000\nHello &lt;world&gt; &amp; everyone\n\n2\n00:00:03.000 --> 00:00:06.875\nSecond phrase\n");
  assert.deepEqual(cues, copy);
  assert.match(transcriptWebVtt([{ startSeconds: 3661.9996, text: "Long video" }], 3670), /01:01:02.000 --> 01:01:10.000/);
});

test("WebVTT preserves known end times and handles invalid, duplicate and out-of-order starts", () => {
  const vtt = transcriptWebVtt([
    { startSeconds: 4, text: "end", endSeconds: 100 },
    { startSeconds: -1, text: "negative" }, { startSeconds: NaN, text: "NaN" },
    { startSeconds: 0, text: "first", endSeconds: 1.25 },
    { startSeconds: 4, text: "same time\n\nline" },
    { startSeconds: 20, text: "outside" }, { startSeconds: 2, text: "" },
  ], 10);
  assert.match(vtt, /00:00:00.000 --> 00:00:01.250/);
  assert.match(vtt, /00:00:04.000 --> 00:00:10.000\nend same time line/);
  assert.doesNotMatch(vtt, /negative|NaN|outside/);
  assert.throws(() => transcriptWebVtt([], 10), /No usable/);
  assert.throws(() => transcriptWebVtt(cues, Infinity), /duration/);
});

test("language labels handle regional tags, provider names, unknown and invalid input", () => {
  assert.deepEqual(captionLanguage("English"), { code: "en", label: "English · Toolkit" });
  assert.equal(captionLanguage("pt_br").code, "pt-BR");
  assert.equal(captionLanguage("en-x-autogen").code, "en");
  assert.equal(captionLanguage("en-US-x-autogen").code, "en-US");
  assert.match(captionLanguage("es-MX").label, /Mexican Spanish.*Toolkit/);
  assert.equal(captionLanguage(null).code, "und");
  assert.throws(() => captionLanguage("../en"), /valid caption language/);
});

test("Bunny receives server-side base64 WebVTT; language replacement uploads before deleting", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const bunny = new BunnyStream(config, (async (url, init) => {
    calls.push({ url: String(url), init });
    return json(init?.method ? { success: true, data: { valid: true } } : {
      status: 4, length: 10,
      captions: [{ srclang: "es", label: "Spanish · Toolkit" }, { srclang: "fr", label: "French from Bunny" }],
    });
  }) as typeof fetch);
  const result = await bunny.syncCaptions(videoId, cues, "en-US");
  assert.equal(result?.language, "en-US");
  assert.ok(calls[1].url.endsWith("/captions/en-US"));
  const payload = JSON.parse(String(calls[1].init?.body));
  assert.equal(payload.label, "American English · Toolkit");
  assert.match(Buffer.from(payload.captionsFile, "base64").toString("utf8"), /^WEBVTT\n/);
  assert.equal((calls[1].init?.headers as Record<string, string>).AccessKey, config.apiKey);
  assert.equal(calls[2].init?.method, "DELETE");
  assert.ok(calls[2].url.endsWith("/captions/es"));
  assert.equal(calls.length, 3);
  assert.ok(!JSON.stringify(result).includes(config.apiKey));
  // The same protected embed remains signed, with optional captions, not forced on.
  const playback = new URL(bunny.playback(videoId).url);
  assert.ok(playback.searchParams.get("token"));
  assert.equal(playback.searchParams.has("captions"), false);
  assert.equal(playback.searchParams.get("autoplay"), "false");
});

test("failed upload preserves old language, checks provider validation, and never deletes unrelated tracks", async () => {
  for (const response of [{ success: false }, { success: true, data: { valid: false } }]) {
    const calls: string[] = [];
    const bunny = new BunnyStream(config, (async (_url, init) => {
      calls.push(init?.method || "GET");
      return json(init?.method ? response : { status: 4, length: 10, captions: [{ srclang: "es", label: "Spanish · Toolkit" }] });
    }) as typeof fetch);
    await assert.rejects(() => bunny.syncCaptions(videoId, cues, "en"), /did not accept/);
    assert.deepEqual(calls, ["GET", "POST"]);
  }
  const methods: string[] = [];
  const bunny = new BunnyStream(config, (async (_url, init) => {
    methods.push(init?.method || "GET");
    return json(init?.method ? { success: true } : { status: 4, length: 10, captions: [{ srclang: "en", label: "External" }, { srclang: "es", label: "Spanish · Toolkit" }] });
  }) as typeof fetch);
  await assert.rejects(() => bunny.syncCaptions(videoId, cues, "en"), /already has a caption track/);
  methods.length = 0;
  await bunny.syncCaptions(videoId, []);
  assert.deepEqual(methods, ["GET", "DELETE"]);
});

test("Bunny rejects auth errors without leaking upstream response or keys", async () => {
  const bunny = new BunnyStream(config, (async () => json({ secret: config.apiKey }, 403)) as typeof fetch);
  await assert.rejects(() => bunny.syncCaptions(videoId, cues, "en"), error => {
    assert.match(String(error), /Bunny rejected access/);
    assert.ok(!String(error).includes(config.apiKey));
    return true;
  });
});

test("shared-video fingerprint is stable and refuses conflicting sources", () => {
  const a = { video_url: url, transcript_cues: cues, transcript_language: "en" };
  assert.equal(captionSourceFingerprint([a]), captionSourceFingerprint([a, a]));
  assert.throws(() => captionSourceFingerprint([a, { ...a, transcript_language: "es" }]), /shared/);
});

test("durable reconciliation handles replacement, removal, retries and shared records without editing content", async () => {
  const client = await pool.connect();
  try {
    await client.query("CREATE TEMP TABLE course_lessons(id text,video_url text,transcript_cues jsonb,transcript_language text,title text,content text)");
    await client.query("CREATE TEMP TABLE training_replays(id text,video_url text,transcript_cues jsonb,transcript_language text)");
    await client.query(captionTableSql.replace("CREATE TABLE IF NOT EXISTS", "CREATE TEMP TABLE"));
    await client.query("INSERT INTO course_lessons VALUES ('lesson',$1,$2,'en','Original title','Original lesson text')", [url, JSON.stringify(cues)]);
    const calls: unknown[] = [];
    let fail = false;
    const deps = {
      database: { connect: async () => ({ query: client.query.bind(client), release: () => {} }) },
      bunny: { libraryId: "123", syncCaptions: async (_id: string, saved: typeof cues | null, language?: string | null) => {
        if (fail) throw new Error("Do not retain signed media URL or provider body");
        calls.push({ saved, language }); return null;
      } },
    };
    const state = async () => (await client.query("SELECT * FROM bunny_caption_sync")).rows[0];
    await syncBunnyCaptionVideo(url, false, deps);
    assert.equal(calls.length, 1);
    await syncBunnyCaptionVideo(url, false, deps);
    assert.equal(calls.length, 1, "unchanged saved cues do not write to Bunny twice");
    await syncBunnyCaptionVideo(url, true, { ...deps, remove: true });
    assert.deepEqual(calls.at(-1), { saved: [], language: undefined });
    assert.equal((await state()).suppressed, true);
    const removedCount = calls.length;
    await syncBunnyCaptionVideo(url, false, deps);
    assert.equal(calls.length, removedCount, "automatic scan respects deliberate caption removal");
    await syncBunnyCaptionVideo(url, true, deps);
    assert.equal((await state()).suppressed, false);
    assert.deepEqual(calls.at(-1), { saved: cues, language: "en" });
    calls.length = 1;
    await client.query("UPDATE course_lessons SET transcript_language='es'");
    fail = true;
    await syncBunnyCaptionVideo(url, false, deps);
    assert.match((await state()).error, /transcript is safe/);
    assert.ok(!(await state()).error.includes("provider body"));
    assert.ok((await state()).next_attempt_at);
    fail = false;
    await syncBunnyCaptionVideo(url, true, deps);
    assert.equal((await state()).error, null);
    assert.deepEqual(calls.at(-1), { saved: cues, language: "es" });
    await client.query("UPDATE course_lessons SET video_url=$1", [url.replace("/embed/", "/play/") + "?token=temporary"]);
    await syncBunnyCaptionVideo(url, false, deps);
    assert.equal(calls.length, 2, "aliases share the same canonical caption state");
    await client.query("UPDATE course_lessons SET transcript_cues=NULL,transcript_language=NULL");
    await syncBunnyCaptionVideo(url, false, deps);
    assert.deepEqual(calls.at(-1), { saved: [], language: null });
    await client.query("UPDATE course_lessons SET transcript_cues=$1,transcript_language='en'", [JSON.stringify(cues)]);
    await syncBunnyCaptionVideo(url, false, deps);
    await client.query("UPDATE course_lessons SET video_url='https://vimeo.com/123'");
    await syncBunnyCaptionVideo(url, false, deps);
    assert.deepEqual(calls.at(-1), { saved: [], language: undefined }, "old video cleaned after replacement");
    const row = (await client.query("SELECT title,content FROM course_lessons")).rows[0];
    assert.deepEqual(row, { title: "Original title", content: "Original lesson text" });
    const count = calls.length;
    await syncBunnyCaptionVideo(url.replace("/123/", "/999/"), true, deps);
    assert.equal(calls.length, count, "other libraries cannot be mutated");
  } finally { client.release(true); }
});

test("all caption management endpoints require administrator permission", async () => {
  const app = express();
  registerBunnyCaptionRoutes(app, (req, res, next) => {
    if (req.headers["x-role"] !== "admin") return void res.status(req.headers["x-role"] ? 403 : 401).end();
    next();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address() as { port: number };
  try {
    for (const kind of ["lessons", "training-replays"]) for (const method of ["GET", "POST", "DELETE"]) {
      const endpoint = `http://127.0.0.1:${address.port}/api/admin/${kind}/anything/bunny-captions`;
      assert.equal((await fetch(endpoint, { method })).status, 401);
      assert.equal((await fetch(endpoint, { method, headers: { "x-role": "member" } })).status, 403);
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("concurrent DELETE queues removal while an older background upload owns the video lock", async () => {
  const client = await pool.connect();
  const contender = await pool.connect();
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>(resolve => { releaseUpload = resolve; });
  let uploadStarted!: () => void;
  const started = new Promise<void>(resolve => { uploadStarted = resolve; });
  let activeWork: Promise<void> | undefined;
  let server: Server | undefined;
  try {
    await client.query("CREATE TEMP TABLE course_lessons(id text,video_url text,transcript_cues jsonb,transcript_language text)");
    await client.query("CREATE TEMP TABLE training_replays(id text,video_url text,transcript_cues jsonb,transcript_language text)");
    await client.query(captionTableSql.replace("CREATE TABLE IF NOT EXISTS", "CREATE TEMP TABLE"));
    await client.query("INSERT INTO course_lessons VALUES ('lesson',$1,$2,'en')", [url, JSON.stringify(cues)]);
    const calls: unknown[] = [];
    const bunny = { libraryId: "123", syncCaptions: async (_id: string, saved: typeof cues | null) => {
      calls.push(saved);
      if (saved?.length) { uploadStarted(); await uploadGate; }
      return null;
    } };
    const backgroundDb = { connect: async () => ({ query: client.query.bind(client), release: () => {} }) };
    activeWork = syncBunnyCaptionVideo(url, false, { bunny, database: backgroundDb });
    await started;
    // Both requests share temporary state, but use distinct real PostgreSQL
    // sessions for advisory locking, exactly as two application instances do.
    const contendedQuery = ((sql: string, values: unknown[]) => /pg_.*advisory/.test(sql)
      ? contender.query(sql, values) : client.query(sql, values)) as typeof client.query;
    const app = express();
    registerBunnyCaptionRoutes(app, (_req, _res, next) => next(), {
      database: { query: client.query.bind(client) }, library: () => "123",
      sync: (value, force, options) => syncBunnyCaptionVideo(value, force, {
        bunny, database: { connect: async () => ({ query: contendedQuery, release: () => {} }) },
        remove: options?.remove,
      }),
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/admin/lessons/lesson/bunny-captions`;
    const response = await fetch(endpoint, { method: "DELETE" });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status, "pending");
    let state = (await client.query("SELECT * FROM bunny_caption_sync")).rows[0];
    assert.equal(state.suppressed, true);
    assert.equal(state.request_version, 1);
    releaseUpload();
    await activeWork;
    state = (await client.query("SELECT * FROM bunny_caption_sync")).rows[0];
    assert.ok(state.request_version > state.completed_version, "an older upload cannot acknowledge the removal");
    await syncBunnyCaptionVideo(url, false, { bunny, database: backgroundDb });
    assert.deepEqual(calls, [cues, []]);
    assert.equal((await (await fetch(endpoint)).json()).status, "removed");
    // Queued re-sync is also preserved even though the last completed hash
    // already matches the unchanged transcript.
    await syncBunnyCaptionVideo(url, true, { bunny, database: backgroundDb });
    assert.deepEqual(calls.at(-1), cues);
  } finally {
    releaseUpload();
    await activeWork?.catch(() => {});
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    client.release(true);
    contender.release(true);
  }
});
