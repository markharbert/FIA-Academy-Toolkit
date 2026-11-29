// @vitest-environment node
import { File } from "node:buffer";
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";

test("the worker fingerprints all file bytes in chunks, independent of its filename", async () => {
  const scope = { postMessage: vi.fn(), onmessage: null as null | ((event: unknown) => Promise<void>) };
  vi.stubGlobal("self", scope);
  try {
    await import("./video-fingerprint.worker");
    const bytes = Buffer.alloc(5 * 1024 ** 2, 7);
    const expected = createHash("sha256").update(bytes).digest("hex");
    for (const name of ["original.mp4", "renamed.mp4"]) {
      scope.postMessage.mockClear();
      await scope.onmessage!({ data: new File([bytes], name) });
      expect(scope.postMessage.mock.calls.at(-1)?.[0]).toEqual({ sha256: expected });
      expect(scope.postMessage.mock.calls.filter(call => call[0].progress)).toHaveLength(2);
    }
    scope.postMessage.mockClear();
    await scope.onmessage!({ data: new File(["different bytes"], "original.mp4") });
    expect(scope.postMessage.mock.calls.at(-1)?.[0].sha256).not.toBe(expected);
  } finally { vi.unstubAllGlobals(); }
});
