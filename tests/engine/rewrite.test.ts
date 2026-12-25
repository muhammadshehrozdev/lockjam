import { beforeAll, describe, expect, it } from "vitest";
import { loadParser } from "@/engine/parse";
import { rewrite } from "@/engine/rewrite";
import { schedule } from "@/engine/schedule";
import { simulate } from "@/engine/simulate";
import type { Workload } from "@/engine/types";
import { REWRITE_CASES } from "../rewrite-cases";
import { analyzeSql } from "./helpers";

beforeAll(() => loadParser());

const safer = (sql: string, wrap = false) => rewrite(analyzeSql(sql, wrap));

function simulateSql(sql: string, wrap: boolean) {
  const analysis = analyzeSql(sql, wrap);
  const profile = { rows: 20_000_000, readsPerSecond: 200, writesPerSecond: 50 };
  const workload: Workload = {
    tables: Object.fromEntries(analysis.tables.map((table) => [table, profile])),
    rowBytes: 200,
    indexesPerTable: 3,
    slowestQuerySeconds: 15,
    connections: 100,
  };
  return simulate(schedule(analysis, workload), workload);
}

describe("the safer version", () => {
  it.each(REWRITE_CASES.flatMap((item) => [[item.sql, false] as const, [item.sql, true] as const]))(
    "%s (wrapped: %s) never blocks for longer, and never for more than a moment",
    (sql, wrap) => {
      const result = safer(sql, wrap);
      expect(result.sql).not.toBeNull();
      const before = simulateSql(sql, wrap);
      const after = simulateSql(result.sql!, result.wrapInTransaction);
      expect(after.schedule.runs.every((run) => run.status === "done")).toBe(true);
      expect(after.longestWait).toBeLessThan(2.5);
      expect(after.longestWait).toBeLessThanOrEqual(before.longestWait + 1e-6);
      expect(after.failed).toBe(0);
    },
  );

  it.each(REWRITE_CASES.map((item) => item.sql))("%s has nothing left to improve afterwards", (sql) => {
    const first = safer(sql);
    expect(safer(first.sql!, first.wrapInTransaction).sql).toBeNull();
  });

  it("leaves good migrations alone", () => {
    expect(safer("CREATE INDEX CONCURRENTLY i ON o (a)").sql).toBeNull();
    expect(safer("CREATE TABLE t (id int); CREATE INDEX ON t (id)").sql).toBeNull();
    expect(safer("").sql).toBeNull();
  });

  it("keeps quick statements in their transaction", () => {
    const { sql } = safer("BEGIN; ALTER TABLE a RENAME TO b; ALTER TABLE c RENAME TO a; COMMIT");
    expect(sql).toMatch(/BEGIN;[\s\S]*RENAME TO b;[\s\S]*COMMIT;/);
    expect(safer("ALTER TABLE a DROP COLUMN x; ALTER TABLE a DROP COLUMN y", true).wrapInTransaction).toBe(true);
  });

  it("turns lock_timeout off before building an index in the background", () => {
    const { sql } = safer("ALTER TABLE o ADD COLUMN a int; CREATE INDEX i ON o (a); ALTER TABLE o DROP COLUMN b");
    const order = [...sql!.matchAll(/SET lock_timeout = (\S+);|CREATE INDEX/g)].map((match) => match[1] ?? "index");
    expect(order).toEqual(["'2s'", "0", "index", "'2s'"]);
  });

  it("keeps schemas and quoted names", () => {
    const { sql } = safer('ALTER TABLE app."Orders" ALTER COLUMN "Total" SET NOT NULL');
    expect(sql).toContain('ALTER TABLE app."Orders" ALTER COLUMN "Total" SET NOT NULL;');
  });

  it("puts brackets around an existing WHERE", () => {
    expect(safer("DELETE FROM o WHERE a = 1 OR b = 2").sql).toContain("AND (a = 1 OR b = 2)");
  });

  it("says when it cannot help", () => {
    expect(safer("VACUUM FULL o").manual.join()).toContain("pg_repack");
    expect(safer("ALTER TABLE o ADD COLUMN a int NOT NULL").manual.join()).toContain("Decide what existing rows");
    expect(safer("UPDATE o SET a = c.a FROM c WHERE c.id = o.id").manual.join()).toContain("joins other tables");
  });
});
