import { beforeAll, describe, expect, it } from "vitest";
import { loadParser } from "@/engine/parse";
import { analyzeSql } from "./helpers";

beforeAll(() => loadParser());

const last = (sql: string, wrap = false) => analyzeSql(sql, wrap).statements.at(-1)!;

// Lock modes and work per rule are checked against a real server in tests/postgres.
// These cover what a server cannot tell us: names, grouping and honesty about gaps.
describe("names", () => {
  it("keeps schemas and quoted names, and treats public as the default", () => {
    expect(analyzeSql('ALTER TABLE app."Order Items" DROP COLUMN a').tables).toEqual(['app."Order Items"']);
    expect(analyzeSql("CREATE INDEX ON public.orders (a); CREATE INDEX ON orders (b)").tables).toEqual(["orders"]);
  });

  it("does not guess which table an index belongs to", () => {
    expect(analyzeSql("DROP INDEX idx_email").tables).toEqual(["the table of idx_email"]);
    expect(analyzeSql("CREATE INDEX i ON orders (a); DROP INDEX i").tables).toEqual(["orders"]);
  });

  it("follows a table through a rename", () => {
    expect(analyzeSql("ALTER TABLE a RENAME TO b; ALTER TABLE b DROP COLUMN c").tables).toEqual(["a"]);
  });
});

describe("tables created in the same migration", () => {
  it("affect nobody", () => {
    const { statements, tables } = analyzeSql(
      "CREATE TABLE t (id int, a int); CREATE INDEX ON t (a); ALTER TABLE t ALTER COLUMN a SET NOT NULL; ALTER TABLE t ADD b int NOT NULL",
    );
    expect(tables).toEqual([]);
    expect(statements.map((statement) => statement.topic)).toEqual(Array(4).fill("new-table"));
    expect(statements.every((statement) => !statement.error)).toBe(true);
  });

  it("still lock the table a foreign key points to", () => {
    expect(last("CREATE TABLE t (o bigint REFERENCES orders (id))").locks).toEqual([
      { table: "orders", mode: "SHARE ROW EXCLUSIVE" },
    ]);
  });

  it("swap places with an old table correctly", () => {
    const { statements } = analyzeSql(
      "CREATE TABLE new_t (id int); ALTER TABLE t RENAME TO old_t; ALTER TABLE new_t RENAME TO t; CREATE INDEX ON t (id); DROP TABLE old_t",
    );
    expect(statements[3].topic).toBe("new-table");
    expect(statements[4].locks).toEqual([{ table: "t", mode: "ACCESS EXCLUSIVE" }]);
  });
});

describe("transactions", () => {
  const ranges = (sql: string, wrap: boolean) => analyzeSql(sql, wrap).units;

  it("commits each statement by itself unless told otherwise", () => {
    expect(ranges("SELECT 1; SELECT 2", false)).toEqual([
      { from: 0, to: 0, transaction: false },
      { from: 1, to: 1, transaction: false },
    ]);
    expect(ranges("SELECT 1; SELECT 2", true)).toEqual([{ from: 0, to: 1, transaction: true }]);
  });

  it("respects BEGIN and COMMIT, even with the wrapper on", () => {
    expect(ranges("SELECT 1; BEGIN; SELECT 2; COMMIT; SELECT 3", true)).toEqual([
      { from: 0, to: 0, transaction: false },
      { from: 1, to: 3, transaction: true },
      { from: 4, to: 4, transaction: false },
    ]);
  });

  it("reports statements Postgres refuses inside a transaction", () => {
    const sql = "CREATE INDEX CONCURRENTLY i ON o (a)";
    expect(last(sql, true).error).toBe("cannot run inside a transaction block");
    expect(last(sql, false).error).toBeUndefined();
  });
});

describe("settings and batches", () => {
  it.each([
    ["SET lock_timeout = '2s'", { seconds: 2, local: false }],
    ["SET LOCAL lock_timeout = 500", { seconds: 0.5, local: true }],
    ["SET lock_timeout = '1min'", { seconds: 60, local: false }],
    ["SET lock_timeout = 0", { seconds: null, local: false }],
    ["RESET lock_timeout", { seconds: null, local: false }],
  ])("%s", (sql, expected) => {
    expect(last(sql).lockTimeout).toEqual(expected);
  });

  it.each([
    ["UPDATE o SET a = 1", "all"],
    ["UPDATE o SET a = 1 WHERE id BETWEEN 1 AND 10000", 10000],
    ["UPDATE o SET a = 1 WHERE id >= 1 AND id < 10001 AND a IS NULL", 10000],
    ["DELETE FROM o WHERE id = 5", 1],
    ["UPDATE o SET a = 1 WHERE id > 5", "all"],
    ["UPDATE o SET a = 1 WHERE id BETWEEN 1 AND 10 OR true", "all"],
  ])("%s touches %s rows", (sql, rows) => {
    expect(last(sql).work).toEqual([{ kind: "row-write", table: "o", rows }]);
  });
});

describe("honesty about gaps", () => {
  it.each([
    "DO $$ BEGIN PERFORM 1; END $$",
    "ALTER TABLE p ATTACH PARTITION c DEFAULT",
    "SET statement_timeout = '5s'",
    "REFRESH MATERIALIZED VIEW mv",
    "DROP SCHEMA old CASCADE",
    "DROP TYPE mood CASCADE",
    "SELECT backfill_orders()",
    "SELECT app.fix(id) FROM orders",
    "WITH moved AS (DELETE FROM orders RETURNING *) INSERT INTO archive SELECT * FROM moved",
    "PREPARE TRANSACTION 'x'",
  ])("says so for %s", (sql) => {
    expect(last(sql).topic).toBe("not-modelled");
  });

  it.each([
    "SELECT pg_catalog.set_config('search_path', '', false)",
    "SELECT setval('orders_id_seq', max(id)) FROM orders",
    "DROP TYPE mood",
    "WITH a AS (SELECT 1) SELECT * FROM a",
  ])("does not cry wolf over %s", (sql) => {
    expect(last(sql).topic).toBe("no-impact");
  });

  it("warns about what CASCADE reaches", () => {
    expect(last("TRUNCATE orders CASCADE").notes.join()).toContain("empties every table");
    expect(last("DROP TABLE orders CASCADE").notes.join()).toContain("in either direction");
  });

  it("assumes the slow case for a function it does not know", () => {
    const statement = last("ALTER TABLE o ADD COLUMN a text DEFAULT my_fn()");
    expect(statement.topic).toBe("rewrite");
    expect(statement.notes.join()).toContain("my_fn()");
  });
});
