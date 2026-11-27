import { test } from "node:test";
import assert from "node:assert/strict";
import { runCourseVideoImportBatch } from "./course-bunny-worker";

test("server import processing is bounded and needs no browser advance requests", async () => {
  const processed: string[] = [];
  await runCourseVideoImportBatch(async () => "course", async course => { processed.push(course); });
  assert.equal(processed.length, 8);
});
test("a busy course ends the pass without overlapping its migration", async () => {
  let calls = 0;
  await runCourseVideoImportBatch(async () => "busy", async () => { calls++; return null; });
  assert.equal(calls, 1);
});
test("empty queues stop immediately and transient failures remain retryable", async () => {
  await runCourseVideoImportBatch(async () => undefined, async () => { throw new Error("must not run"); });
  await assert.rejects(runCourseVideoImportBatch(async () => "course", async () => { throw new Error("temporary failure"); }), /temporary failure/);
});
