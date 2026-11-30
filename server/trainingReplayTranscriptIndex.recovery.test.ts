import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticationTimeout, createFaultPool, deferred, rows, settle } from "./test-support/fault-pool";

const injected = vi.hoisted(() => ({ pool: undefined as unknown }));
vi.mock("./db", () => ({ get pool() { return injected.pool; } }));

describe("replay transcript index polling recovery", () => {
  let harness: ReturnType<typeof createFaultPool>;
  let start: () => void;
  const version = { id: "version-a", replayId: "replay-a", transcriptText: "Useful words.", transcriptCues: null };
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    harness = createFaultPool();
    injected.pool = harness.pool;
    start = (await import("./trainingReplayTranscriptIndex")).startTrainingReplayTranscriptIndexWorker;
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

  it("resets working after startup AND poll acquisition failures, then indexes on a fresh connection", async () => {
    harness.connections.push(authenticationTimeout(), authenticationTimeout());
    let pending = true;
    harness.execute((sql) => {
      if (sql.includes("WITH candidate")) {
        if (pending) { pending = false; return rows(version); }
        return rows();
      }
      if (/BEGIN|DELETE FROM|INSERT INTO|SET index_status = 'complete'|COMMIT/.test(sql)) return rows();
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    start();
    start(); // starting twice must not install another drain interval
    await settle();
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledWith(
      "[Replay transcript index] startup failed:", expect.objectContaining({ code: "08P01" }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledWith(
      "[Replay transcript index] poll failed:", expect.objectContaining({ code: "08P01" }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(harness.clients).toHaveLength(3);
    expect(harness.queries.every((query) => query.client === harness.clients[2])).toBe(true);
    expect(harness.queries.filter((query) => query.text.includes("INSERT INTO"))).toHaveLength(1);
    expect(harness.queries.filter((query) => query.text === "COMMIT")).toHaveLength(1);
    expect(harness.counts()).toEqual([1, 1, 0]);
    const claims = harness.queries.filter((query) => query.text.includes("WITH candidate")).length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(harness.queries.filter((query) => query.text.includes("WITH candidate"))).toHaveLength(claims + 1);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("does not overlap drains during a slow acquisition or transaction", async () => {
    const handshake = deferred();
    const commit = deferred<ReturnType<typeof rows>>();
    harness.connections.push(handshake);
    let pending = true;
    harness.execute((sql) => {
      if (sql.includes("WITH candidate")) {
        if (pending) { pending = false; return rows(version); }
        return rows();
      }
      if (sql === "COMMIT") return commit.promise;
      return rows();
    });
    start();
    await settle();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(harness.counts()).toEqual([1, 0, 0]);
    expect(harness.clients).toHaveLength(1);
    expect(harness.queries).toHaveLength(0);
    handshake.resolve();
    await settle();
    expect(harness.queries.at(-1)?.text).toBe("COMMIT");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(harness.queries.filter((query) => query.text.includes("WITH candidate"))).toHaveLength(1);
    expect(harness.counts()).toEqual([1, 0, 0]);
    commit.resolve(rows());
    await settle();
    expect(harness.counts()).toEqual([1, 1, 0]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(harness.queries.filter((query) => query.text.includes("WITH candidate"))).toHaveLength(3);
    expect(harness.queries.filter((query) => query.text === "COMMIT")).toHaveLength(1);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("handles explicit transaction checkout failure without leaking a slot or silently retrying the failed version", async () => {
    // Retire the claim connection so the following explicit connect must handshake.
    await harness.pool.end();
    harness = createFaultPool({ maxUses: 1 });
    injected.pool = harness.pool;
    harness.connections.push(null, authenticationTimeout());
    let claims = 0;
    harness.execute((sql, values) => {
      if (sql.includes("WITH candidate")) return ++claims === 1 ? rows(version) : rows();
      expect(sql).toContain("SET index_status = 'failed'");
      expect(values).toEqual(["version-a", "Authentication timed out"]);
      return rows();
    });
    start();
    await settle();
    expect(harness.queries.filter((query) => query.text.includes("SET index_status = 'failed'"))).toHaveLength(1);
    expect(harness.queries.some((query) => query.text === "BEGIN")).toBe(false);
    expect(harness.counts()).toEqual([0, 0, 0]);
    const previous = claims;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(claims).toBe(previous + 1);
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("rolls back and releases a checked-out client on transaction failure, then keeps polling", async () => {
    let claims = 0;
    harness.execute((sql) => {
      if (sql.includes("WITH candidate")) return ++claims === 1 ? rows(version) : rows();
      if (sql.includes("INSERT INTO")) throw authenticationTimeout();
      return rows();
    });
    start();
    await settle();
    expect(harness.queries.filter((query) => query.text === "ROLLBACK")).toHaveLength(1);
    expect(harness.queries.some((query) => query.text === "COMMIT")).toBe(false);
    expect(harness.queries.filter((query) => query.text.includes("SET index_status = 'failed'"))).toHaveLength(1);
    expect(harness.counts()).toEqual([1, 1, 0]);
    const previous = claims;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(claims).toBe(previous + 1);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("resets working even when acquiring the failure-status update also fails", async () => {
    await harness.pool.end();
    harness = createFaultPool({ maxUses: 1 });
    injected.pool = harness.pool;
    // The claim succeeds, but transaction checkout AND error recording fail.
    harness.connections.push(null, authenticationTimeout(), authenticationTimeout());
    const pending = [version, { ...version, id: "version-b", replayId: "replay-b" }];
    harness.execute((sql) => {
      if (sql.includes("WITH candidate")) {
        const next = pending.shift();
        return next ? rows(next) : rows();
      }
      return rows();
    });
    start();
    await settle();
    expect(console.error).toHaveBeenCalledWith(
      "[Replay transcript index] startup failed:", expect.objectContaining({ code: "08P01" }),
    );
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(harness.queries).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(harness.queries.filter((query) => query.text === "COMMIT")).toHaveLength(1);
    const insert = harness.queries.find((query) => query.text.includes("INSERT INTO"));
    expect(insert?.values.slice(0, 2)).toEqual(["version-b", "replay-b"]);
    expect(harness.queries.some((query) => query.text === "ROLLBACK")).toBe(false);
    expect(harness.counts()).toEqual([0, 0, 0]);
    // Only pending work resumes: this does not invent a retry of version-a,
    // whose persisted processing status could not be updated during the outage.
    expect(console.error).toHaveBeenCalledTimes(1);
  });
});
