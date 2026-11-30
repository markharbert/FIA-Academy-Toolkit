import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticationTimeout, createFaultPool, deferred, rows, settle } from "./test-support/fault-pool";

const deps = vi.hoisted(() => ({
  pool: undefined as unknown,
  storage: {
    getTrainingReplay: vi.fn(),
    getTrainingReplayTagVocabulary: vi.fn(),
    saveTrainingReplayTranscript: vi.fn(),
  },
  mkdir: vi.fn(), unlink: vi.fn(),
  extract: vi.fn(), transcribe: vi.fn(), chapters: vi.fn(), metadata: vi.fn(),
  videoId: vi.fn(), download: vi.fn(), duration: vi.fn(), thumbnail: vi.fn(), sync: vi.fn(),
  imported: vi.fn(), slot: vi.fn(), startIndex: vi.fn(),
}));
vi.mock("./db", () => ({ get pool() { return deps.pool; } }));
vi.mock("./storage", () => ({ storage: deps.storage }));
vi.mock("fs", () => ({ default: { promises: { mkdir: deps.mkdir, unlink: deps.unlink } } }));
vi.mock("./ffmpeg", () => ({ extractRemoteAudioSegments: deps.extract }));
vi.mock("./vimeo", () => ({
  extractVimeoVideoId: deps.videoId,
  getVimeoVideoDownload: deps.download,
  getVimeoVideoDurationMinutes: deps.duration,
  getVimeoVideoThumbnail: deps.thumbnail,
  syncVimeoChapters: deps.sync,
}));
vi.mock("./ai", () => ({
  transcribeAudioWithTimestamps: deps.transcribe,
  generateLessonChapters: deps.chapters,
  generateReplayMetadata: deps.metadata,
}));
vi.mock("./imported-video-transcription", () => ({
  getImportedVideoTranscript: deps.imported,
  withAutomaticTranscriptionSlot: deps.slot,
}));
vi.mock("./trainingReplayTranscriptIndex", () => ({
  startTrainingReplayTranscriptIndexWorker: deps.startIndex,
}));

describe("replay transcription polling recovery", () => {
  let harness: ReturnType<typeof createFaultPool>;
  let start: () => void;
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    // One use per client forces actual acquisition on each subsequent claim.
    harness = createFaultPool({ maxUses: 1 });
    deps.pool = harness.pool;
    deps.storage.getTrainingReplay.mockImplementation(async (id) =>
      ({ id, title: "Replay", videoUrl: `https://vimeo.com/${id}`, transcriptProcessingAttempts: 1 }));
    deps.storage.getTrainingReplayTagVocabulary.mockResolvedValue([]);
    deps.storage.saveTrainingReplayTranscript.mockResolvedValue(true);
    deps.mkdir.mockResolvedValue(undefined);
    deps.unlink.mockResolvedValue(undefined);
    deps.videoId.mockImplementation((url) => url.split("/").at(-1));
    deps.download.mockResolvedValue({ link: "https://video.invalid/test" });
    deps.duration.mockResolvedValue(1);
    deps.thumbnail.mockResolvedValue(null);
    deps.sync.mockResolvedValue(undefined);
    deps.extract.mockResolvedValue({ success: true, segmentPaths: ["/fake/segment.mp3"], segmentDurationSeconds: 600 });
    deps.imported.mockImplementation(async (_id, generate) => ({ ...(await generate()), source: "test" }));
    deps.slot.mockImplementation((work) => work());
    deps.chapters.mockResolvedValue([]);
    deps.metadata.mockResolvedValue({ description: "Description", tags: [] });
    start = (await import("./trainingReplayTranscriptWorker")).startTrainingReplayTranscriptWorker;
  });
  afterEach(async () => {
    vi.clearAllTimers();
    expect(harness.pool.waitingCount).toBe(0);
    expect(harness.pool.totalCount).toBe(harness.pool.idleCount);
    await harness.pool.end();
    expect(harness.counts()).toEqual([0, 0, 0]);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("recovers startup and later claim acquisitions without losing video capacity or duplicating active external work", async () => {
    const gates = [deferred<{ text: string; cues: []; language: string }>(), deferred<{ text: string; cues: []; language: string }>()];
    let generated = 0;
    deps.transcribe.mockImplementation(() => gates[generated++].promise);
    const queued = ["111", "222"];
    harness.execute((sql) => {
      expect(sql).toContain("WITH candidate");
      const id = queued.shift();
      return id ? rows({ id }) : rows();
    });
    // Startup fails; next poll claims 111, then its second acquisition fails.
    harness.connections.push(authenticationTimeout(), null, authenticationTimeout());
    start();
    start();
    await settle();
    expect(deps.startIndex).toHaveBeenCalledTimes(1);
    expect(deps.transcribe).not.toHaveBeenCalled();
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledWith(
      "[Replay transcript queue] startup failed:", expect.objectContaining({ code: "08P01" }),
    );
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
    expect(harness.clients).toHaveLength(3);
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledWith(
      "[Replay transcript queue] poll failed:", expect.objectContaining({ code: "08P01" }),
    );
    // The first video remains in flight; fresh polling can still fill slot two.
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(harness.clients).toHaveLength(4);
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
    expect(harness.queries.map((query) => query.client)).toEqual([harness.clients[1], harness.clients[3]]);
    expect(deps.storage.getTrainingReplay.mock.calls.map(([id]) => id)).toEqual(["111", "222"]);
    expect(deps.storage.saveTrainingReplayTranscript).not.toHaveBeenCalled();
    // Normal polls while both slots are busy cannot launch another paid call.
    const claimCount = harness.queries.length;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(harness.queries).toHaveLength(claimCount);
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
    gates.forEach((gate) => gate.resolve({ text: "Transcript.", cues: [], language: "en" }));
    await settle();
    expect(deps.storage.saveTrainingReplayTranscript.mock.calls.map(([id]) => id).sort()).toEqual(["111", "222"]);
    expect(deps.imported).toHaveBeenCalledTimes(2);
    expect(deps.download).toHaveBeenCalledTimes(2);
    expect(deps.extract).toHaveBeenCalledTimes(2);
    expect(deps.unlink).toHaveBeenCalledTimes(2);
    const afterCompletion = harness.queries.length;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(harness.queries.length).toBeGreaterThan(afterCompletion);
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("marks an already-transcribed replay complete after acquisition recovery without making external calls", async () => {
    deps.storage.getTrainingReplay.mockResolvedValue({
      id: "333", videoUrl: "https://vimeo.com/333", transcriptText: "Previously saved transcript.",
    });
    let pending = true;
    harness.connections.push(authenticationTimeout(), authenticationTimeout());
    harness.execute((sql, values) => {
      if (sql.includes("WITH candidate")) {
        if (pending) { pending = false; return rows({ id: "333" }); }
        return rows();
      }
      expect(sql).toContain("transcript_processing_status='complete'");
      expect(values).toEqual(["333"]);
      return rows();
    });
    start();
    await settle();
    await vi.advanceTimersByTimeAsync(8_000);
    await settle();
    expect(harness.clients.length).toBeGreaterThanOrEqual(3);
    expect(deps.storage.getTrainingReplay).toHaveBeenCalledExactlyOnceWith("333");
    expect(harness.queries.filter((query) => query.text.includes("transcript_processing_status='complete'"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(8_000);
    for (const external of [deps.imported, deps.transcribe, deps.extract, deps.download, deps.metadata]) {
      expect(external).not.toHaveBeenCalled();
    }
    expect(deps.storage.saveTrainingReplayTranscript).not.toHaveBeenCalled();
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledTimes(2);
  });
});
