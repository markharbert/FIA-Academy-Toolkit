import { test } from "node:test";
import assert from "node:assert/strict";
import { getImportedVideoTranscript, withAutomaticTranscriptionSlot } from "./imported-video-transcription";

const sample = { text: "A useful training transcript.", language: "en", cues: [{ startSeconds: 0, text: "A useful training transcript." }] };
const track = (id: string, language = "en") => ({ id, language, name: language, type: "subtitles", link: "https://example.invalid/captions.vtt" });

test("usable Vimeo captions are used without requesting AI transcription", async () => {
  let generated = false;
  const result = await getImportedVideoTranscript("123", async () => { generated = true; return sample; }, {
    list: async () => [track("1")], fetch: async () => sample,
  });
  assert.equal(generated, false);
  assert.match(result.source, /Vimeo captions/);
  assert.equal(result.cues[0].startSeconds, 0);
});
test("English captions are preferred when multiple languages exist", async () => {
  let fetched = "";
  await getImportedVideoTranscript("123", async () => sample, {
    list: async () => [track("de", "de"), track("en", "en-US")],
    fetch: async (_video, id) => { fetched = id; return sample; },
  });
  assert.equal(fetched, "en");
});
test("missing captions trigger automatic timestamped audio transcription", async () => {
  let calls = 0;
  const result = await getImportedVideoTranscript("123", async () => { calls++; return sample; }, { list: async () => [] });
  assert.equal(calls, 1);
  assert.match(result.source, /Gemini/);
});
test("empty or inaccessible caption tracks fall back to usable audio", async () => {
  for (const listFails of [true, false]) {
    const result = await getImportedVideoTranscript("123", async () => sample, {
      list: async () => { if (listFails) throw new Error("403"); return [track("1")]; },
      fetch: async () => ({ ...sample, cues: [] }),
    });
    assert.match(result.source, /Gemini/);
  }
});
test("temporary caption failures retry instead of spending money on unnecessary transcription", async () => {
  for (const stage of ["list", "fetch"]) {
    let generated = false;
    await assert.rejects(() => getImportedVideoTranscript("123", async () => { generated = true; return sample; }, {
      list: async () => { if (stage === "list") throw new Error("429"); return [track("1")]; },
      fetch: async () => { throw new Error("503"); },
    }), /temporarily unavailable/);
    assert.equal(generated, false);
  }
});
test("silent audio is reported as a failure rather than saved as an empty transcript", async () => {
  await assert.rejects(() => getImportedVideoTranscript("123", async () => ({ ...sample, text: "", cues: [] }), { list: async () => [] }), /No timestamped speech/);
});
test("automatic course and replay work share three AI slots and release failed slots", async () => {
  let active = 0, maximum = 0;
  await Promise.all(Array.from({ length: 20 }, (_, index) => withAutomaticTranscriptionSlot(async () => {
    active++; maximum = Math.max(maximum, active);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (index === 0) throw new Error("provider failure");
    } finally { active--; }
  }).catch(() => undefined)));
  assert.equal(maximum, 3);
  assert.equal(active, 0);
  assert.equal(await withAutomaticTranscriptionSlot(async () => "available"), "available");
});
