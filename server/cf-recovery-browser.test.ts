import assert from "node:assert/strict";
import test from "node:test";
import type { Browser } from "puppeteer-core";
import { CF_RECOVERY_BROWSER_OPTIONS, withCfRecoveryBrowser } from "./cf-recovery-browser";

function fakeBrowser(close: () => Promise<void> = async () => {}) {
  let killed = 0;
  return {
    browser: { close, process: () => ({ kill: () => { killed++; } }) } as unknown as Browser,
    killed: () => killed,
  };
}
test("SSO does not enable the network tracker that timed out in production", () => {
  assert.equal(CF_RECOVERY_BROWSER_OPTIONS.networkEnabled, false);
  assert.equal(CF_RECOVERY_BROWSER_OPTIONS.args?.includes("--single-process"), false);
  assert.ok(CF_RECOVERY_BROWSER_OPTIONS.protocolTimeout! < 30_000);
});
test("successful recovery closes Chromium and preserves its result", async () => {
  let closed = 0;
  const fixture = fakeBrowser(async () => { closed++; });
  assert.equal(await withCfRecoveryBrowser(async () => fixture.browser, async () => "session"), "session");
  assert.equal(closed, 1);
  assert.equal(fixture.killed(), 0);
});
test("a hanging browser operation is killed without waiting minutes", async () => {
  const fixture = fakeBrowser();
  await assert.rejects(withCfRecoveryBrowser(async () => fixture.browser, () => new Promise(() => {}), 15, 5), /timed out/);
  assert.ok(fixture.killed() >= 1);
});
test("a hung Chromium close is also bounded", async () => {
  const fixture = fakeBrowser(() => new Promise(() => {}));
  assert.equal(await withCfRecoveryBrowser(async () => fixture.browser, async () => "ok", 100, 5), "ok");
  assert.equal(fixture.killed(), 1);
});
test("Chromium that launches after its deadline is killed and never used", async () => {
  const fixture = fakeBrowser();
  let complete!: (browser: Browser) => void;
  let used = false;
  await assert.rejects(withCfRecoveryBrowser(() => new Promise(resolve => { complete = resolve; }), async () => { used = true; }, 10, 5), /timed out/);
  complete(fixture.browser);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(used, false);
  assert.equal(fixture.killed(), 1);
});
