/**
 * Runs each kind of statement on a real Postgres server and compares what the
 * server did with what the engine claims. Needs DATABASE_URL (a superuser on a
 * throwaway server); the tests create and drop their own database.
 */
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stronger } from "@/engine/locks";
import { loadParser } from "@/engine/parse";
import { LOCK_MODES, type LockMode } from "@/engine/types";
import { analyzeSql } from "../engine/helpers";

const url = process.env.DATABASE_URL;
const DATABASE = "lockjam_locks_test";
const TABLES = ["orders", "customers"] as const;

const SCHEMA = `
  CREATE TABLE customers (id bigint PRIMARY KEY);
  CREATE TABLE orders (
    id bigint PRIMARY KEY, customer_id bigint, email varchar(50), total int, note text, code int NOT NULL
  );
  INSERT INTO customers SELECT g FROM generate_series(1, 100) g;
  INSERT INTO orders SELECT g, g, 'e' || g, g, 'n', g FROM generate_series(1, 100) g;
  CREATE INDEX idx_email ON orders (email);
  CREATE UNIQUE INDEX uq_code ON orders (code);
  CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
`;

const ADD_FK = "ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (customer_id) REFERENCES customers (id)";
const ADD_CHECK = "ALTER TABLE orders ADD CONSTRAINT c CHECK (note IS NOT NULL)";

const CASES = [
  "ALTER TABLE orders ADD COLUMN a int",
  "ALTER TABLE orders ADD COLUMN a int DEFAULT 5",
  "ALTER TABLE orders ADD COLUMN a int NOT NULL DEFAULT 5",
  "ALTER TABLE orders ADD COLUMN a timestamptz DEFAULT now()",
  "ALTER TABLE orders ADD COLUMN a jsonb DEFAULT '{}'::jsonb",
  "ALTER TABLE orders ADD COLUMN a uuid DEFAULT gen_random_uuid()",
  "ALTER TABLE orders ADD COLUMN a timestamptz DEFAULT clock_timestamp()",
  "ALTER TABLE orders ADD COLUMN a bigserial",
  "ALTER TABLE orders ADD COLUMN a int GENERATED ALWAYS AS IDENTITY",
  "ALTER TABLE orders ADD COLUMN a int GENERATED ALWAYS AS (total * 2) STORED",
  "ALTER TABLE orders ADD COLUMN a int CHECK (a > 0)",
  "ALTER TABLE orders ADD COLUMN a int UNIQUE",
  "ALTER TABLE orders ADD COLUMN a bigint REFERENCES customers (id)",
  "ALTER TABLE orders ADD COLUMN a bigint DEFAULT 1 REFERENCES customers (id)",
  "ALTER TABLE orders ADD COLUMN a int, ALTER COLUMN note SET NOT NULL",
  "ALTER TABLE orders ADD COLUMN a uuid DEFAULT gen_random_uuid(), ALTER COLUMN note SET NOT NULL",
  "ALTER TABLE orders DROP COLUMN note",
  "ALTER TABLE orders ALTER COLUMN total TYPE bigint",
  "ALTER TABLE orders ALTER COLUMN email TYPE varchar(10)",
  "ALTER TABLE orders ALTER COLUMN note SET NOT NULL",
  "ALTER TABLE orders ALTER COLUMN code DROP NOT NULL",
  "ALTER TABLE orders ALTER COLUMN total SET DEFAULT 1",
  "ALTER TABLE orders ALTER COLUMN total SET STATISTICS 500",
  "ALTER TABLE orders SET (fillfactor = 80)",
  "ALTER TABLE orders SET UNLOGGED",
  "ALTER TABLE orders DISABLE TRIGGER ALL",
  "ALTER TABLE orders ENABLE ROW LEVEL SECURITY",
  "ALTER TABLE orders ADD CONSTRAINT u UNIQUE (total)",
  "ALTER TABLE orders ADD CONSTRAINT u UNIQUE USING INDEX uq_code",
  "ALTER TABLE orders DROP CONSTRAINT orders_pkey",
  ADD_CHECK,
  `${ADD_CHECK} NOT VALID`,
  `${ADD_CHECK} NOT VALID; ALTER TABLE orders VALIDATE CONSTRAINT c; ALTER TABLE orders ALTER COLUMN note SET NOT NULL`,
  ADD_FK,
  `${ADD_FK} NOT VALID`,
  `${ADD_FK} NOT VALID; ALTER TABLE orders DROP CONSTRAINT fk`,
  "ALTER TABLE orders RENAME COLUMN note TO memo",
  "ALTER TABLE orders RENAME TO orders_old",
  "CREATE INDEX i ON orders (total)",
  "DROP INDEX uq_code",
  "REINDEX TABLE orders",
  "CREATE TABLE t (id int, o bigint REFERENCES orders (id))",
  "CREATE TABLE t (id int); CREATE INDEX ON t (id)",
  "CREATE TRIGGER tr BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION touch()",
  "CREATE POLICY p ON orders USING (true)",
  "CLUSTER orders USING idx_email",
  "TRUNCATE orders",
  "DROP TABLE customers",
  "LOCK TABLE orders IN SHARE MODE",
  "UPDATE orders SET total = 1",
  "DELETE FROM orders WHERE id BETWEEN 1 AND 10",
  "ANALYZE orders",
];

function toMode(name: string): LockMode {
  const wanted = name.replace(/Lock$/, "").toUpperCase();
  return LOCK_MODES.find((mode) => mode.replaceAll(" ", "") === wanted)!;
}

function strongestPerTable(locks: { table: string; mode: LockMode }[]) {
  const result: Record<string, LockMode> = {};
  for (const { table, mode } of locks) result[table] = result[table] ? stronger(result[table], mode) : mode;
  return result;
}

describe.skipIf(!url)("engine claims against a real Postgres server", () => {
  let admin: Client;
  let db: Client;
  const connect = async () => {
    const target = new URL(url!);
    target.pathname = `/${DATABASE}`;
    const client = new Client({ connectionString: target.href });
    await client.connect();
    return client;
  };

  beforeAll(async () => {
    await loadParser();
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
    db = await connect();
  });
  beforeEach(async () => {
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await db.query(SCHEMA);
  });
  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
  });

  const tableIds = async () => {
    const { rows } = await db.query(
      "SELECT c.oid::int, relname, relfilenode::int FROM pg_class c WHERE relname = ANY($1)",
      [TABLES],
    );
    return new Map<number, { name: string; file: number }>(
      rows.map((row) => [row.oid, { name: row.relname, file: row.relfilenode }]),
    );
  };

  it.each(CASES)("%s", async (sql) => {
    const claimed = analyzeSql(sql, true).statements;
    const before = await tableIds();
    const messages: string[] = [];
    const listen = (notice: { message?: string }) => messages.push(notice.message ?? "");

    await db.query("BEGIN");
    await db.query("SET LOCAL client_min_messages = debug1");
    db.on("notice", listen);
    try {
      await db.query(sql);
    } finally {
      db.off("notice", listen);
    }
    const { rows: locks } = await db.query(
      "SELECT relation::int, mode FROM pg_locks WHERE pid = pg_backend_pid() AND relation = ANY($1::oid[])",
      [[...before.keys()]],
    );
    const { rows: files } = await db.query("SELECT oid::int, relfilenode::int FROM pg_class WHERE oid = ANY($1::oid[])", [
      [...before.keys()],
    ]);
    await db.query("ROLLBACK");

    const actualLocks = strongestPerTable(
      locks.map((row) => ({ table: before.get(row.relation)!.name, mode: toMode(row.mode) })),
    );
    // DROP INDEX does not name its table, so the engine says "the table of ...".
    const claimedLocks = claimed
      .flatMap((statement) => statement.locks)
      .map((lock) => ({ ...lock, table: lock.table.replace(/^the table of .*/, "orders") }));
    expect(strongestPerTable(claimedLocks)).toEqual(actualLocks);

    const work = claimed.flatMap((statement) => statement.work);
    const claims = (kind: string) => work.some((item) => item.kind === kind);
    const said = (pattern: RegExp) => messages.some((message) => pattern.test(message));
    // TRUNCATE also gives the table new, empty files. There is nothing to copy or index.
    const rewritten = !/^TRUNCATE/.test(sql) && files.some((row) => row.relfilenode !== before.get(row.oid)!.file);
    expect(claims("rewrite")).toBe(rewritten);
    if (!rewritten && !/^TRUNCATE/.test(sql)) {
      expect(claims("scan")).toBe(said(/^verifying table|^validating foreign key/));
      expect(claims("index-build")).toBe(said(/^building index ".*" on table "orders"/));
    }
  });

  it("agrees on which statements fail", async () => {
    for (const [sql, wrap] of [
      ["ALTER TABLE orders ADD COLUMN a int NOT NULL", false],
      ["CREATE INDEX CONCURRENTLY i ON orders (total)", true],
      ["DROP INDEX CONCURRENTLY idx_email", true],
      ["REINDEX TABLE CONCURRENTLY orders", true],
      ["VACUUM orders", true],
    ] as const) {
      const { error } = analyzeSql(sql, wrap).statements[0];
      expect(error, sql).toBeTruthy();
      if (wrap) await db.query("BEGIN");
      await expect(db.query(sql), sql).rejects.toThrow(error);
      if (wrap) await db.query("ROLLBACK");
    }
  });

  it.each([
    "CREATE INDEX CONCURRENTLY i ON orders (total)",
    "DROP INDEX CONCURRENTLY idx_email",
    "REINDEX TABLE CONCURRENTLY orders",
  ])("%s lets reads and writes through", async (sql) => {
    const [claim] = analyzeSql(sql).statements;
    const reader = await connect();
    const worker = await connect();
    try {
      // An open transaction keeps the statement waiting, so its locks can be inspected.
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await reader.query("SELECT count(*) FROM orders");
      const pid = (await worker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const running = worker.query(sql);
      let modes: LockMode[] = [];
      for (let i = 0; i < 100 && !modes.includes("SHARE UPDATE EXCLUSIVE"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { rows } = await db.query(
          "SELECT mode FROM pg_locks WHERE pid = $1 AND relation = 'orders'::regclass AND granted",
          [pid],
        );
        modes = rows.map((row) => toMode(row.mode));
      }
      expect(modes.reduce(stronger)).toBe(claim.locks[0].mode);
      await db.query("INSERT INTO orders (id, code) VALUES (1000, 1000)");
      await reader.query("COMMIT");
      await running;
    } finally {
      await reader.end();
      await worker.end();
    }
  });

  it("holds up plain reads behind a waiting ALTER TABLE", async () => {
    const reader = await connect();
    const migration = await connect();
    try {
      await reader.query("BEGIN; SELECT count(*) FROM orders;");
      const altering = migration.query("ALTER TABLE orders ADD COLUMN a int");
      await new Promise((resolve) => setTimeout(resolve, 200));
      await db.query("SET lock_timeout = '200ms'");
      await expect(db.query("SELECT 1 FROM orders LIMIT 1")).rejects.toThrow("lock timeout");
      await db.query("RESET lock_timeout");
      await reader.query("COMMIT");
      await altering;
      await db.query("SELECT 1 FROM orders LIMIT 1");
    } finally {
      await reader.end();
      await migration.end();
    }
  });

  it("leaves an invalid index when lock_timeout stops CREATE INDEX CONCURRENTLY", async () => {
    const reader = await connect();
    try {
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM orders;");
      await db.query("SET lock_timeout = '200ms'");
      await expect(db.query("CREATE INDEX CONCURRENTLY i ON orders (total)")).rejects.toThrow("lock timeout");
      await db.query("RESET lock_timeout");
      const { rows } = await db.query("SELECT indisvalid FROM pg_index WHERE indexrelid = 'i'::regclass");
      expect(rows).toEqual([{ indisvalid: false }]);
    } finally {
      await reader.end();
    }
  });

  it("skips the rewrite when a varchar limit is raised, as the note says", async () => {
    const before = await tableIds();
    await db.query("ALTER TABLE orders ALTER COLUMN email TYPE varchar(100)");
    expect(await tableIds()).toEqual(before);
  });
});

describe.runIf(!url)("engine claims against a real Postgres server", () => {
  it.skip("skipped: set DATABASE_URL to run these", () => {});
});
