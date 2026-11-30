import { EventEmitter } from "node:events";
import pg from "pg";

export const authenticationTimeout = () =>
  Object.assign(new Error("Authentication timed out"), { code: "08P01" });

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// A turn of the event loop, not a sleep: drains pg-pool's nextTick callbacks
// and the workers' promise chains. Timers remain under the test's control.
export const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

type Result = { rows: Record<string, unknown>[]; rowCount: number };
type Callback = (error?: Error | null, result?: Result) => void;
export const rows = (...values: Record<string, unknown>[]): Result =>
  ({ rows: values, rowCount: values.length });

/**
 * Use the installed pg.Pool lifecycle, replacing ONLY its wire client.
 * No db.ts import, environment reads, sockets, or real SQL. Unexpected SQL fails.
 */
export function createFaultPool(options: { max?: number; maxUses?: number; connectionTimeoutMillis?: number } = {}) {
  const clients: FakeClient[] = [];
  const connections: (Error | null | ReturnType<typeof deferred<void>>)[] = [];
  const queries: { client: FakeClient; text: string; values: unknown[] }[] = [];
  let execute: (text: string, values: unknown[]) => Result | Promise<Result> =
    (text) => { throw new Error(`Unexpected SQL: ${text}`); };

  class FakeClient extends EventEmitter {
    _queryable = true;
    _ending = false;
    ended = false;
    constructor() { super(); clients.push(this); }
    connect(callback: (error?: Error) => void) {
      const outcome = connections.shift();
      queueMicrotask(() => {
        if (outcome instanceof Error) callback(outcome);
        else if (outcome) void outcome.promise.then(() => callback(), (error) => callback(error));
        else callback();
      });
    }
    query(text: string, values?: unknown[] | Callback, callback?: Callback): Promise<Result> | void {
      const params = Array.isArray(values) ? values : [];
      const done = typeof values === "function" ? values : callback;
      queries.push({ client: this, text, values: params });
      const result = Promise.resolve().then(() => execute(text, params));
      if (!done) return result;
      void result.then((value) => done(null, value), (error) => done(error));
    }
    end(callback?: () => void) {
      this.ended = true;
      this._ending = true;
      queueMicrotask(() => { this.emit("end"); callback?.(); });
    }
  }

  const pool = new pg.Pool({
    ...options,
    max: options.max ?? 1,
    idleTimeoutMillis: 0,
    // pg accepts a custom wire client; it never constructs pg.Client here.
    Client: FakeClient,
  } as pg.PoolConfig);
  return {
    pool, clients, connections, queries,
    execute(handler: typeof execute) { execute = handler; },
    counts: () => [pool.totalCount, pool.idleCount, pool.waitingCount],
  };
}
