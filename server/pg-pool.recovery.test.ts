import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticationTimeout, createFaultPool, deferred, rows, settle } from "./test-support/fault-pool";

describe("installed pg.Pool recovery (no application wrapper)", () => {
  let harness: ReturnType<typeof createFaultPool>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    harness = createFaultPool({ connectionTimeoutMillis: 50 });
    harness.execute(() => rows({ ok: true }));
  });
  afterEach(async () => {
    expect(harness.pool.waitingCount).toBe(0);
    expect(harness.pool.totalCount).toBe(harness.pool.idleCount);
    await harness.pool.end();
    expect(harness.counts()).toEqual([0, 0, 0]);
    vi.useRealTimers();
  });

  it("discards an 08P01 handshake slot and runs the next query on a fresh client", async () => {
    const error = authenticationTimeout();
    harness.connections.push(error);
    await expect(harness.pool.query("probe")).rejects.toBe(error);
    expect(harness.counts()).toEqual([0, 0, 0]);
    expect(harness.queries).toHaveLength(0);
    await expect(harness.pool.query("probe")).resolves.toMatchObject({ rows: [{ ok: true }] });
    expect(harness.clients).toHaveLength(2);
    expect(harness.queries[0].client).toBe(harness.clients[1]);
    expect(harness.counts()).toEqual([1, 1, 0]);
    // pg-pool removes failed handshakes; it does not promise client.end().
  });

  it("emits an idle connection error, removes that client, and replaces it", async () => {
    // This listener is TEST-ONLY: db.ts currently has no pool error listener.
    const onError = vi.fn();
    harness.pool.on("error", onError);
    await harness.pool.query("probe");
    const idle = harness.clients[0];
    const error = authenticationTimeout();
    idle.emit("error", error);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, idle);
    expect(idle.ended).toBe(true);
    expect(harness.counts()).toEqual([0, 0, 0]);
    await harness.pool.query("probe");
    expect(harness.clients).toHaveLength(2);
    expect(harness.queries[1].client).not.toBe(idle);
    expect(harness.counts()).toEqual([1, 1, 0]);
  });

  it("unblocks a bounded pending query after a held handshake fails", async () => {
    const handshake = deferred();
    harness.connections.push(handshake);
    const first = harness.pool.query("first");
    const failed = expect(first).rejects.toMatchObject({ code: "08P01" });
    const second = harness.pool.query("second");
    expect(harness.counts()).toEqual([1, 0, 1]);
    await settle();
    handshake.reject(authenticationTimeout());
    await failed;
    await expect(second).resolves.toMatchObject({ rows: [{ ok: true }] });
    expect(harness.clients).toHaveLength(2);
    expect(harness.queries.map((query) => query.text)).toEqual(["second"]);
    expect(harness.counts()).toEqual([1, 1, 0]);
  });

  it("expires a queued acquisition at its configured bound without executing it later", async () => {
    const held = await harness.pool.connect();
    const pending = harness.pool.query("must not run");
    const rejected = expect(pending).rejects.toThrow("timeout exceeded when trying to connect");
    expect(harness.counts()).toEqual([1, 0, 1]);
    await vi.advanceTimersByTimeAsync(49);
    expect(harness.pool.waitingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(harness.counts()).toEqual([1, 0, 0]);
    held.release(authenticationTimeout());
    await settle();
    await harness.pool.query("fresh");
    expect(harness.queries.map((query) => query.text)).toEqual(["fresh"]);
    expect(harness.clients).toHaveLength(2);
    expect(harness.counts()).toEqual([1, 1, 0]);
  });
});
