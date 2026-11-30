/**
 * Run: npm run test:bunny-browser (requires the normal development app running).
 * Uses disposable development users, real UI login/admin checks, real picker,
 * real signed replay claims and real browser TUS/XHR/localStorage.
 * Only provider/video records and the picker host page are isolated in memory.
 * No live Bunny requests or replay database writes are permitted.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import bcrypt from "bcrypt";
import { build } from "esbuild";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { pool } from "../server/db";
import { createUploadFixture } from "./fixtures/bunny-upload-provider";

const domain = process.env.REPLIT_DEV_DOMAIN;
assert.ok(domain, "REPLIT_DEV_DOMAIN is required; only run against the development preview");
const origin = `https://${domain}`;
const prefix = "/__bunny_browser_fixture";
const users = [randomUUID(), randomUUID()].map((id) => ({
  id, email: `bunny-browser-${id}@example.invalid`, password: randomBytes(24).toString("hex"),
}));
let browser: Browser;
let page: Page;
let fixture: Awaited<ReturnType<typeof createUploadFixture>>;
let bundle = "";
const browserErrors: string[] = [];
const interceptionErrors: unknown[] = [];

before(async () => {
  bundle = (await build({
    entryPoints: ["scripts/fixtures/bunny-picker-browser.tsx"], bundle: true, write: false,
    format: "iife", platform: "browser", jsx: "automatic",
    alias: { "@": path.resolve("client/src"), "tus-js-client": path.resolve("scripts/fixtures/bunny-tus-client.ts") },
    define: { "process.env.NODE_ENV": '"test"' },
  })).outputFiles[0].text;
  fixture = await createUploadFixture(origin);
  assert.equal((await fetch(`${fixture.origin}/api/admin/bunny/videos`)).status, 401, "Fixture must honor the real app's logged-out admin guard");
  for (const user of users) {
    await pool.query("INSERT INTO users(id,email,password_hash,is_admin) VALUES($1,$2,$3,true)", [user.id, user.email, await bcrypt.hash(user.password, 10)]);
  }
  browser = await puppeteer.launch({
    executablePath: process.env.CHROMIUM_PATH || execFileSync("which", ["chromium"]).toString().trim(),
    headless: true, dumpio: Boolean(process.env.BUNNY_BROWSER_DEBUG), args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  page = await browser.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => browserErrors.push(String(error)));
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    void (async () => {
      const url = new URL(request.url());
      if (url.origin === "https://video.bunnycdn.com" || url.hostname.endsWith("mediadelivery.net")) {
        throw new Error("A live Bunny request escaped the isolated fixture");
      }
      if (url.origin !== origin) return void await request.continue();
      if (url.pathname === prefix) return void await request.respond({
        status: 200, contentType: "text/html",
        body: `<html><head><title>Bunny interruption fixture</title></head><body><div id="root"></div><script src="${prefix}.js"></script></body></html>`,
      });
      if (url.pathname === `${prefix}.js`) return void await request.respond({ status: 200, contentType: "application/javascript", body: bundle });
      if (url.pathname.startsWith("/api/admin/bunny/") || url.pathname.includes("/bunny-upload") || url.pathname.startsWith("/__bunny_tus")) {
        const headers = { ...request.headers() };
        delete headers.host;
        delete headers["content-length"];
        // Chromium's intercepted header list can omit HttpOnly cookies.
        headers.cookie = (await page.cookies(origin)).map(({ name, value }) => `${name}=${value}`).join("; ");
        const response = await fetch(fixture.origin + url.pathname + url.search, {
          method: request.method(), headers,
          body: ["GET", "HEAD"].includes(request.method()) ? undefined : await request.fetchPostData(),
          redirect: "error",
        });
        return void await request.respond({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
      }
      // Never allow this test host to save or delete an actual replay.
      if (url.pathname.startsWith("/api/admin/training-replays")) throw new Error("Unexpected live replay write/read");
      await request.continue();
    })().catch(async (error) => {
      interceptionErrors.push(error);
      if (!request.isInterceptResolutionHandled()) await request.abort();
    });
  });
  await login(0);
});

after(async () => {
  if (process.env.BUNNY_BROWSER_DEBUG) console.log("Cleanup: closing browser");
  await browser?.close();
  if (process.env.BUNNY_BROWSER_DEBUG) console.log("Cleanup: closing fixture server");
  await fixture?.close();
  if (process.env.BUNNY_BROWSER_DEBUG) console.log("Cleanup: deleting disposable accounts");
  for (const user of users) {
    await pool.query("DELETE FROM user_sessions WHERE sess->>'userId'=$1", [user.id]);
    await pool.query("DELETE FROM users WHERE id=$1", [user.id]);
  }
  await pool.end();
  if (process.env.BUNNY_BROWSER_DEBUG) console.log("Cleanup: finished");
  assert.deepEqual(interceptionErrors, [], "No unexpected requests or fixture errors");
  assert.deepEqual(browserErrors, [], "No browser runtime errors");
});

async function login(index: number) {
  await page.goto(`${origin}/login`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('input[name="email"]');
  await page.type('input[name="email"]', users[index].email);
  await page.type('input[name="password"]', users[index].password);
  const response = page.waitForResponse((response) => response.url() === `${origin}/api/auth/login` && response.request().method() === "POST");
  await page.click('[data-testid="button-login-submit"]');
  assert.equal((await response).status(), 200, "Normal application login must succeed");
  await page.waitForFunction(() => !location.pathname.startsWith("/login"));
}

async function button(text: string) {
  await page.waitForFunction((text) => [...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === text), {}, text);
  const buttons = await page.$$("button");
  for (const button of buttons) if ((await button.evaluate((button) => button.textContent?.trim())) === text) return button;
  throw new Error(`Missing button: ${text}`);
}
async function click(text: string) { await (await button(text)).click(); }
async function text(value: string) {
  await page.waitForFunction((value) => document.body.textContent?.includes(value), {}, value);
}
async function open(replay = "replay-a", clear = true) {
  await page.goto(`${origin}${prefix}?replay=${replay}`, { waitUntil: "load" });
  if (clear) {
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: "load" });
  }
  await click("Choose Bunny video");
  await page.waitForSelector("#bunny-video-file");
}
async function selectFile(name = "original.mp4") {
  // Real browser File, stable fingerprint across page reload/reselection.
  await page.$eval("#bunny-video-file", (input, name) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x".repeat(1024 * 1024)], name, { type: "video/mp4", lastModified: 1700000000000 }));
    (input as HTMLInputElement).files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, name);
}
async function record(replay = "replay-a") {
  return page.evaluate((replay) => JSON.parse(localStorage.getItem(`fia-bunny-upload:${replay}`) || "null"), replay);
}
async function waitForOffset(videoId: string) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const transfer = [...fixture.transfers.values()].find((transfer) => transfer.videoId === videoId);
    if (transfer && transfer.offset > 0 && transfer.offset < transfer.size) return transfer.offset;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Upload never reached a resumable, nonzero TUS offset");
}
async function start() {
  await selectFile();
  await click("Start upload");
  await button("Pause");
  const saved = await record();
  assert.ok(saved?.videoId && saved?.uploadToken);
  await waitForOffset(saved.videoId);
  return saved;
}
function assertSameClaim(saved: any, resumed: any) {
  assert.equal(resumed.videoId, saved.videoId);
  assert.equal(resumed.uploadToken, saved.uploadToken);
  assert.equal(resumed.replayId, saved.replayId);
  const claim = JSON.parse(Buffer.from(saved.uploadToken.split(".")[0], "base64url").toString());
  assert.equal(claim.actor, users[0].id);
  assert.equal(claim.replay, saved.replayId);
  assert.equal(claim.video, saved.videoId);
}
async function assertResumed(saved: any, creates: number, callStart: number) {
  await button("Pause");
  await page.waitForFunction(() => document.body.textContent?.includes("Uploading"));
  assertSameClaim(saved, await record());
  assert.equal(fixture.creates, creates, "Resume must never create a second video");
  const authorization = fixture.authorizations.at(-1)!;
  assert.equal(authorization.videoId, saved.videoId);
  assert.equal(authorization.replay, saved.replayId);
  assert.equal(authorization.token, saved.uploadToken);
  assert.equal(authorization.status, 200);
  // Require fresh HEAD and PATCH requests, not an earlier resume's history.
  const deadline = Date.now() + 20000;
  while (!fixture.tusCalls.slice(callStart).some((call) => call.method === "PATCH" && call.videoId === saved.videoId && call.offset > 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(fixture.tusCalls.slice(callStart).some((call) => call.method === "HEAD" && call.videoId === saved.videoId));
  assert.ok(fixture.tusCalls.slice(callStart).some((call) => call.method === "PATCH" && call.videoId === saved.videoId && call.offset > 0));
  assert.equal([...fixture.transfers.values()].filter((transfer) => transfer.videoId === saved.videoId).length, 1);
  await click("Pause");
}

test("pause/resume and pause-close/reopen retain the original VideoId, claim and TUS resource", async () => {
  await open();
  const saved = await start();
  const creates = fixture.creates;
  await click("Pause");
  let callStart = fixture.tusCalls.length;
  await click("Resume upload");
  await assertResumed(saved, creates, callStart);
  await click("Resume upload");
  await button("Pause");
  await page.keyboard.press("Escape");
  await click("Pause & close");
  await click("Choose Bunny video");
  callStart = fixture.tusCalls.length;
  await click("Resume upload");
  await assertResumed(saved, creates, callStart);
});

test("reload and original-file reselection use the stored offset, not another video's fingerprint", async () => {
  await open();
  const saved = await start();
  const creates = fixture.creates;
  // Another upload of the same file has the same TUS fingerprint. Its videoId
  // must be ignored even if it is encountered first in browser storage.
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) => key.startsWith("tus::"))!;
    const original = localStorage.getItem(key)!;
    const decoy = JSON.parse(original);
    decoy.metadata.videoId = "00000000-0000-4000-8000-000000000001";
    decoy.uploadUrl = `${location.origin}/__bunny_tus/wrong-video`;
    localStorage.removeItem(key);
    localStorage.setItem(key.replace(/::[^:]+$/, "::decoy"), JSON.stringify(decoy));
    localStorage.setItem(key, original);
  });
  await page.reload({ waitUntil: "load" }); // Abrupt interruption, without clicking Pause.
  await click("Choose Bunny video");
  await page.waitForSelector("#bunny-video-file");
  assert.equal(await page.$eval("#bunny-video-file", (input) => (input as HTMLInputElement).files?.length), 0);
  await selectFile("different.mp4");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Resume upload")), false);
  await selectFile();
  const callStart = fixture.tusCalls.length;
  await click("Resume upload");
  await assertResumed(saved, creates, callStart);
});

test("expired transfer authorization can be refreshed without replacing the video or replay claim", async () => {
  await open();
  const saved = await start();
  const creates = fixture.creates;
  fixture.expireAuthorization(saved.credentials.signature); // Provider's 403 at credential expiry.
  await text("unexpected response");
  // Production signatures use whole seconds. Ensure the refreshed signature is
  // newer, while the provider continues rejecting the old signature permanently.
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, (saved.credentials.expires - 86400 + 1) * 1000 - Date.now())));
  const callStart = fixture.tusCalls.length;
  await click("Retry upload");
  await assertResumed(saved, creates, callStart);
  const refreshed = await record();
  assert.ok(refreshed.credentials.expires > saved.credentials.expires);
  assert.notEqual(refreshed.credentials.signature, saved.credentials.signature);
});

test("failed encoding is never resumed or selected; a new video needs an explicit new-upload action", async () => {
  await open();
  const saved = await start();
  await click("Pause");
  fixture.videos.get(saved.videoId)!.status = 5;
  const transfers = fixture.tusCalls.length;
  const creates = fixture.creates;
  await click("Resume upload");
  await text("This Bunny video failed");
  assert.equal(fixture.tusCalls.length, transfers);
  assert.equal(fixture.creates, creates);
  assert.equal(await page.$eval("#selection", (node) => node.textContent), "");
  await click("Start a new upload");
  await button("Pause");
  const replacement = await record();
  assert.notEqual(replacement.videoId, saved.videoId);
  assert.equal(fixture.creates, creates + 1);
  assert.equal(fixture.videos.get(saved.videoId)!.status, 5);
  await click("Pause");
});

test("completed and encoding videos cannot receive more bytes or create an accidental duplicate", async () => {
  await open();
  const saved = await start();
  await click("Pause");
  fixture.videos.get(saved.videoId)!.status = 2;
  const transfers = fixture.tusCalls.length;
  const creates = fixture.creates;
  await click("Resume upload");
  await text("Bunny is encoding this video");
  assert.equal(await (await button("Start upload")).evaluate((button) => button.disabled), true);
  fixture.videos.get(saved.videoId)!.status = 4;
  await text("Encoding complete");
  assert.equal(await (await button("Start upload")).evaluate((button) => button.disabled), true);
  assert.equal(fixture.tusCalls.length, transfers);
  assert.equal(fixture.creates, creates);
  await click("Use this video");
  const selection = await page.$eval("#selection", (node) => JSON.parse(node.textContent!));
  assert.equal(selection.replayId, "replay-a");
  assert.equal(selection.video.guid, saved.videoId);
  // Reloading a completed saved record must also protect it from overwrite.
  await open("replay-a", false);
  await selectFile();
  await click("Resume upload");
  await text("Encoding complete");
  assert.equal(fixture.tusCalls.length, transfers);
  assert.equal(fixture.creates, creates);
});

test("a different replay cannot reuse the saved replay-bound claim", async () => {
  await open();
  const saved = await start();
  await click("Pause");
  const creates = fixture.creates;
  const transfers = fixture.tusCalls.length;
  await open("replay-b", false);
  // Corrupt/tamper the storage scope to exercise the actual server claim check.
  await page.evaluate((saved) => localStorage.setItem("fia-bunny-upload:replay-b", JSON.stringify({ ...saved, replayId: "replay-b" })), saved);
  await page.reload({ waitUntil: "load" });
  await click("Choose Bunny video");
  await page.waitForSelector("#bunny-video-file");
  await selectFile();
  await click("Resume upload");
  await text("cannot be resumed by this account");
  assert.equal(fixture.authorizations.at(-1)!.status, 403);
  assert.equal(fixture.creates, creates);
  assert.equal(fixture.tusCalls.length, transfers);
  assert.equal(await page.$eval("#selection", (node) => node.textContent), "");
});

test("signing in as a different admin in the same browser cannot resume the first admin's claim", async () => {
  await open();
  const saved = await start();
  await click("Pause");
  const creates = fixture.creates;
  const transfers = fixture.tusCalls.length;
  assert.equal(await page.evaluate(async () => (await fetch("/api/auth/logout", { method: "POST" })).status), 200);
  await login(1);
  await open("replay-a", false);
  await selectFile();
  await click("Resume upload");
  await text("cannot be resumed by this account");
  assert.equal(fixture.authorizations.at(-1)!.actor, users[1].id);
  assert.equal(fixture.authorizations.at(-1)!.status, 403);
  assertSameClaim(saved, await record());
  assert.equal(fixture.creates, creates);
  assert.equal(fixture.tusCalls.length, transfers);
  assert.equal(await page.$eval("#selection", (node) => node.textContent), "");
});
