import { test } from "node:test";
import assert from "node:assert/strict";
import { connectBunnyPlayer } from "./bunny-player";

test("Bunny chapters seek and transcript time updates use a scoped, cleaned-up player connection", () => {
  const sent: any[] = [];
  const listeners = new Map<string, (event: any) => void>();
  const frameListeners = new Map<string, () => void>();
  const source = { postMessage: (data: string, origin: string) => sent.push({ ...JSON.parse(data), origin }) };
  const iframe = {
    src: "https://player.mediadelivery.net/embed/123/a-video",
    contentWindow: source,
    addEventListener: (name: string, handler: () => void) => frameListeners.set(name, handler),
    removeEventListener: (name: string) => frameListeners.delete(name),
  } as unknown as HTMLIFrameElement;
  const target = {
    addEventListener: (name: string, handler: (event: any) => void) => listeners.set(name, handler),
    removeEventListener: (name: string) => listeners.delete(name),
  } as unknown as Window;
  const times: number[] = [];
  const realProgress: number[] = [];
  const player = connectBunnyPlayer(iframe, (time) => times.push(time), 42, target, (time) => realProgress.push(time));
  assert.equal(sent[0].value, "ready");
  const emit = (payload: any, origin = "https://player.mediadelivery.net", windowSource = source) =>
    listeners.get("message")?.({ origin, source: windowSource, data: JSON.stringify(payload) });
  emit({ context: "player.js", event: "ready" }, "https://attacker.test");
  assert.equal(sent.length, 1);
  emit({ context: "player.js", event: "ready" });
  assert.ok(sent.some((message) => message.method === "setCurrentTime" && message.value === 42));
  emit({ context: "player.js", event: "timeupdate", value: { seconds: 43.5 } });
  assert.equal(times.at(-1), 43.5);
  player.seek(100);
  assert.equal(times.at(-1), 100);
  assert.deepEqual(realProgress, [43.5], "seeking must not count as evidence of actual playback");
  emit({ context: "untrusted", event: "timeupdate", value: { seconds: 999 } });
  assert.equal(times.at(-1), 100);
  player.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(frameListeners.size, 0);
  assert.ok(sent.some((message) => message.method === "removeEventListener" && message.value === "timeupdate"));
});
