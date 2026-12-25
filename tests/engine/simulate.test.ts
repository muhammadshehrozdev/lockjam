import { beforeAll, describe, expect, it } from "vitest";
import { estimateSeconds } from "@/engine/cost";
import { loadParser } from "@/engine/parse";
import { schedule } from "@/engine/schedule";
import { simulate } from "@/engine/simulate";
import type { Workload } from "@/engine/types";
import { analyzeSql } from "./helpers";

beforeAll(() => loadParser());

const workload = (overrides: Partial<Workload> = {}): Workload => ({
  tables: { orders: { rows: 10_000_000, readsPerSecond: 200, writesPerSecond: 50 } },
  rowBytes: 200,
  indexesPerTable: 3,
  slowestQuerySeconds: 0,
  connections: 1_000_000,
  ...overrides,
});

const run = (sql: string, load = workload(), wrap = false) => {
  const plan = schedule(analyzeSql(sql, wrap), load);
  const result = simulate(plan, load);
  const stream = (traffic: "read" | "write", table = "orders") =>
    result.streams.find((item) => item.traffic === traffic && item.table === table)!;
  return { plan, result, reads: stream("read"), writes: stream("write"), stream };
};

describe("a table lock", () => {
  it("stops writes but not reads while an index is built", () => {
    const load = workload();
    const { reads, writes } = run("CREATE INDEX i ON orders (a)", load);
    const seconds = estimateSeconds([{ kind: "index-build", table: "orders", concurrent: false, indexes: 1 }], load, "typical");
    expect(writes.blockedSeconds).toBeCloseTo(seconds);
    expect(writes.delayed).toBeCloseTo(50 * seconds);
    expect(reads.delayed).toBe(0);
  });

  it("fails requests that wait more than 30 seconds", () => {
    const { writes } = run("ALTER TABLE orders ALTER COLUMN a TYPE bigint");
    expect(writes.blockedSeconds).toBeGreaterThan(30);
    expect(writes.failed).toBeCloseTo(50 * (writes.blockedSeconds - 30));
    expect(writes.longestWait).toBe(30);
  });

  it("blocks nobody when the work happens in the background", () => {
    const { result, plan } = run("CREATE INDEX CONCURRENTLY i ON orders (a)");
    expect(plan.end).toBeGreaterThan(10);
    expect(result.delayed).toBe(0);
  });
});

describe("the queue behind a slow query", () => {
  const busy = workload({ slowestQuerySeconds: 20 });

  it("turns an instant ALTER into a 20 second outage", () => {
    const { reads, plan } = run("ALTER TABLE orders ADD COLUMN a int", busy);
    expect(reads.blockedSeconds).toBeCloseTo(20.02);
    expect(plan.windows[0].cause).toBe("waiting");
  });

  it("does not affect locks that allow reads", () => {
    expect(run("CREATE INDEX i ON orders (a)", busy).plan.runs[0].startedAt).toBe(0);
  });

  it("is cut short by lock_timeout, which retries until it gets through", () => {
    const { reads, plan } = run("SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN a int", busy);
    // Attempts at 0 s and 12 s give up after 2 s. The one at 24 s finds the query gone.
    expect(plan.retries).toBe(2);
    expect(plan.runs[1].attempts.map((attempt) => Math.round(attempt.from))).toEqual([0, 12, 24]);
    expect(reads.regions).toHaveLength(3);
    expect(reads.longestWait).toBeCloseTo(2);
  });

  it("uses SET LOCAL only until the transaction ends", () => {
    const sql = "BEGIN; SET LOCAL lock_timeout = '1s'; SELECT 1; COMMIT; ALTER TABLE orders ADD COLUMN a int";
    expect(run(sql, busy).plan.retries).toBe(0);
  });

  it("breaks CREATE INDEX CONCURRENTLY when lock_timeout is set", () => {
    const load = workload({ slowestQuerySeconds: 300 });
    const { plan } = run("SET lock_timeout = '2s'; CREATE INDEX CONCURRENTLY i ON orders (a); SELECT 1", load);
    expect(plan.runs.map((item) => item.status)).toEqual(["done", "failed", "not-run"]);
  });
});

describe("a transaction", () => {
  const sql = "ALTER TABLE orders ADD COLUMN a int; UPDATE orders SET a = 1";

  it("keeps the ALTER's lock while the UPDATE runs", () => {
    const apart = run(sql);
    const together = run(sql, workload(), true);
    expect(apart.reads.blockedSeconds).toBeCloseTo(0.02);
    expect(together.reads.blockedSeconds).toBeCloseTo(together.plan.end);
  });

  it("rolls back and repeats everything after a lock timeout", () => {
    const load = workload({ slowestQuerySeconds: 5 });
    const { plan } = run("SET lock_timeout = '1s'; CREATE INDEX i ON orders (a); ALTER TABLE orders DROP COLUMN b", load, true);
    expect(plan.runs.every((item) => item.status === "done")).toBe(true);
    // The index takes longer than the slow query, so the ALTER never has to wait.
    expect(plan.retries).toBe(0);
    const again = run("SET lock_timeout = '1s'; CREATE TRIGGER t BEFORE INSERT ON orders EXECUTE FUNCTION f(); ALTER TABLE orders DROP COLUMN b", load, true);
    expect(again.plan.retries).toBe(1);
    expect(again.plan.runs[1].attempts).toHaveLength(2);
  });
});

describe("a bulk update", () => {
  it("blocks more and more writes until it commits, and no reads", () => {
    const { writes, reads, result } = run("UPDATE orders SET a = 1");
    const seconds = result.schedule.end;
    expect(writes.delayed).toBeCloseTo((50 * seconds) / 2);
    expect(reads.delayed).toBe(0);
  });

  it("barely matters in small batches", () => {
    expect(run("UPDATE orders SET a = 1 WHERE id BETWEEN 1 AND 10000").writes.delayed).toBeLessThan(0.01);
  });
});

describe("the connection pool", () => {
  it("takes reads down too once waiting writes hold every connection", () => {
    const { result, reads, writes } = run("CREATE INDEX i ON orders (a)", workload({ connections: 100 }));
    // 50 writes a second fill 100 connections in 2 seconds.
    expect(result.poolExhausted).toHaveLength(1);
    expect(result.poolExhausted[0].from).toBeCloseTo(2);
    expect(reads.regions).toEqual([{ from: expect.closeTo(2), until: writes.regions[0].until, onlyPool: true }]);
  });

  it("never fills when timeouts free connections fast enough", () => {
    const load = workload({ connections: 100 });
    load.tables.orders.writesPerSecond = 3;
    expect(run("CREATE INDEX i ON orders (a)", load).result.poolExhausted).toEqual([]);
  });

  it("reaches other tables", () => {
    const load = workload({ connections: 100 });
    load.tables.users = { rows: 10, readsPerSecond: 10, writesPerSecond: 1 };
    expect(run("CREATE INDEX i ON orders (a)", load).stream("read", "users").delayed).toBeGreaterThan(0);
  });
});

describe("totals and individual requests agree", () => {
  it.each([
    ["CREATE INDEX i ON orders (a)", 100],
    ["UPDATE orders SET a = 1", 1_000_000],
    ["SET lock_timeout = '2s'; ALTER TABLE orders ADD COLUMN a int", 300],
  ])("%s with %i connections", (sql, connections) => {
    const load = workload({ connections, slowestQuerySeconds: 15 });
    const { result } = run(sql, load);
    result.streams.forEach((stream, index) => {
      const count = 20_000;
      const step = (result.end + 2) / count;
      let delayed = 0;
      let failed = 0;
      for (let i = 0; i < count; i++) {
        const arrival = -2 + (i + 0.5) * step;
        const fate = result.fate(index, arrival, (i * 0.618034) % 1);
        if (fate.at > arrival) delayed += step * stream.perSecond;
        if (fate.outcome === "timed-out") failed += step * stream.perSecond;
      }
      expect(Math.abs(delayed - stream.delayed)).toBeLessThan(1 + stream.delayed * 0.01);
      expect(Math.abs(failed - stream.failed)).toBeLessThan(1 + stream.failed * 0.01);
    });
  });
});

describe("failures over time", () => {
  it("start 30 seconds in and add up to the total", () => {
    const { result } = run("ALTER TABLE orders ALTER COLUMN a TYPE bigint");
    expect(result.failedBy(29)).toBe(0);
    expect(result.failedBy(40)).toBeCloseTo(250 * 10);
    expect(result.failedBy(result.end)).toBeCloseTo(result.failed);
  });
});

describe("extreme input", () => {
  it.each([
    [0, 0, 0],
    [1_000_000_000, 100_000, 100_000],
  ])("%i rows and %i requests a second give finite numbers", (rows, readsPerSecond, writesPerSecond) => {
    const load = workload({ connections: 100, slowestQuerySeconds: 60, tables: { orders: { rows, readsPerSecond, writesPerSecond } } });
    const { result } = run("ALTER TABLE orders ADD COLUMN a int; UPDATE orders SET a = 1; CREATE INDEX ON orders (a)", load, true);
    for (const stream of result.streams) {
      for (const value of [stream.blockedSeconds, stream.delayed, stream.failed, stream.longestWait]) expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(Number.isFinite(result.delayed + result.failed + result.end)).toBe(true);
    expect(Number.isFinite(result.waitingAt(10).read)).toBe(true);
  });

  it("handles an empty migration", () => {
    expect(run("").result.delayed).toBe(0);
  });
});
