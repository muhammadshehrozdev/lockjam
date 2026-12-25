/** Checks on a real server that the safer version ends up in the same place as the original. */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadParser, parseSql } from "@/engine/parse";
import { rewrite } from "@/engine/rewrite";
import { analyzeSql } from "../engine/helpers";
import { REWRITE_CASES } from "../rewrite-cases";

const url = process.env.DATABASE_URL;
const DATABASE = "lockjam_rewrite_test";

const SCHEMA = `
  DROP SCHEMA public CASCADE; CREATE SCHEMA public;
  CREATE TABLE customers (id bigint PRIMARY KEY);
  CREATE TABLE orders (id bigint PRIMARY KEY, customer_id bigint, email text, total int, note text);
  CREATE TABLE events (id bigint, kind text);
  INSERT INTO customers SELECT g FROM generate_series(1, 100) g;
  INSERT INTO orders SELECT g, g, 'e' || g, g, 'n' FROM generate_series(1, 100) g;
  INSERT INTO events SELECT g, 'k' FROM generate_series(1, 100) g;
  CREATE INDEX idx_email ON orders (email);
`;

describe.skipIf(!url)("the safer version on a real Postgres server", () => {
  let admin: Client;
  let db: Client;

  beforeAll(async () => {
    await loadParser();
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
    const target = new URL(url!);
    target.pathname = `/${DATABASE}`;
    db = new Client({ connectionString: target.href });
    await db.connect();
  });
  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
  });

  /** Runs statements one at a time, the way the safer version is meant to be run. */
  async function apply(sql: string) {
    const outcome = parseSql(sql);
    if (!outcome.ok) throw new Error(`${outcome.message}\n${sql}`);
    for (const statement of outcome.statements) await db.query(statement.sql);
  }

  /** Column order is left out: a swapped column moves to the end, which Postgres cannot avoid. */
  async function describeDatabase(withRows: boolean) {
    const query = async (sql: string) => (await db.query(sql)).rows;
    const columns = await query(`
      SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS fallback
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY 1, 2`);
    const constraints = await query(`
      SELECT conrelid::regclass::text AS relation, conname, pg_get_constraintdef(oid) AS definition, convalidated
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`);
    const indexes = await query(`
      SELECT indexrelid::regclass::text AS name, pg_get_indexdef(indexrelid) AS definition, indisvalid
      FROM pg_index WHERE indrelid::regclass::text IN ('orders', 'customers', 'events') ORDER BY 1`);
    const leftovers = await query(`
      SELECT proname AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      UNION ALL SELECT tgname FROM pg_trigger WHERE NOT tgisinternal`);
    const rows = withRows ? await query("SELECT to_jsonb(orders) AS row FROM orders ORDER BY id") : [];
    return { columns, constraints, indexes, leftovers, rows };
  }

  it.each(REWRITE_CASES)("$sql", async ({ sql, finish, randomValues }) => {
    await db.query(SCHEMA);
    await db.query(sql);
    const original = await describeDatabase(!randomValues);

    await db.query(SCHEMA);
    await apply(rewrite(analyzeSql(sql)).sql!);
    if (finish) await db.query(finish);
    expect(await describeDatabase(!randomValues)).toEqual(original);
    await db.query("RESET lock_timeout");
  });

  it("keeps a changing column in step while old rows are still being filled in", async () => {
    await db.query(SCHEMA);
    const { sql } = rewrite(analyzeSql("ALTER TABLE orders ALTER COLUMN total TYPE bigint"));
    await apply(sql!.split("-- Repeat")[0]);
    await db.query("INSERT INTO orders (id, total) VALUES (500, 42); UPDATE orders SET total = 43 WHERE id = 1");
    const { rows } = await db.query("SELECT id::int, total_new::int FROM orders WHERE total_new IS NOT NULL ORDER BY id");
    expect(rows).toEqual([{ id: 1, total_new: 43 }, { id: 500, total_new: 42 }]);
    await db.query("RESET lock_timeout");
  });
});
