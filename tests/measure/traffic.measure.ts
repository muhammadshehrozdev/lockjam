/**
 * Sends steady traffic to a real Postgres server while a migration runs, then
 * compares what the clients saw with what the simulator predicts. Writes the
 * comparison to test-results/traffic.txt.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadParser } from "@/engine/parse";
import { schedule } from "@/engine/schedule";
import { simulate } from "@/engine/simulate";
import type { TrafficClass, Workload } from "@/engine/types";
import { analyzeSql } from "../engine/helpers";

const url = process.env.DATABASE_URL;
const DATABASE = "lockjam_measure";
const ROWS = 2_000_000;
const PER_SECOND = 50;
const CONNECTIONS = 90;

const CASES: { name: string; sql: string; slowQuery?: number }[] = [
  { name: "ADD COLUMN, idle table", sql: "ALTER TABLE orders ADD COLUMN a int" },
  { name: "ADD COLUMN behind a 4 s query", sql: "ALTER TABLE orders ADD COLUMN b int", slowQuery: 4 },
  { name: "Same, with lock_timeout 1 s", sql: "SET lock_timeout = '1s'; ALTER TABLE orders ADD COLUMN c int", slowQuery: 4 },
  { name: "CREATE INDEX", sql: "CREATE INDEX i1 ON orders (email)" },
  { name: "CREATE INDEX CONCURRENTLY", sql: "CREATE INDEX CONCURRENTLY i2 ON orders (email)" },
  { name: "ALTER COLUMN TYPE", sql: "ALTER TABLE orders ALTER COLUMN total TYPE bigint" },
];

const results: Record<string, string | number>[] = [];

describe.skipIf(!url)("predictions against a real server under load", () => {
  const target = () => {
    const address = new URL(url!);
    address.pathname = `/${DATABASE}`;
    return { connectionString: address.href };
  };
  let admin: Client;
  let pool: Pool;

  beforeAll(async () => {
    await loadParser();
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
    pool = new Pool({ ...target(), max: CONNECTIONS });
    // Dropping the database at the end can cut off a connection that is still closing.
    pool.on("connect", (client) => client.on("error", () => {}));
    await pool.query(`CREATE TABLE orders AS
      SELECT g::bigint AS id, md5(g::text) AS email, g::int AS total, repeat('x', 130) AS note
      FROM generate_series(1, ${ROWS}) g`);
    await pool.query("ALTER TABLE orders ADD PRIMARY KEY (id)");
    await pool.query("VACUUM ANALYZE orders");
    // Open the connections up front, so opening them is not mistaken for waiting.
    const clients = await Promise.all(Array.from({ length: CONNECTIONS }, () => pool.connect()));
    clients.forEach((client) => client.release());
  });
  afterAll(async () => {
    const columns = Object.keys(results[0] ?? {});
    const row = (cells: unknown[]) => `| ${cells.join(" | ")} |`;
    const table = [row(columns), row(columns.map(() => "---")), ...results.map((result) => row(Object.values(result)))];
    mkdirSync("test-results", { recursive: true });
    writeFileSync("test-results/traffic.txt", `${table.join("\n")}\n`);
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
  });

  it.each(CASES)("$name", async ({ name, sql, slowQuery = 0 }) => {
    const latencies: Record<TrafficClass, number[]> = { read: [], write: [] };
    const inFlight: Promise<void>[] = [];
    const send = (traffic: TrafficClass) => {
      const id = 1 + Math.floor(Math.random() * ROWS);
      const text = traffic === "read" ? "SELECT note FROM orders WHERE id = $1" : "UPDATE orders SET note = note WHERE id = $1";
      const started = performance.now();
      inFlight.push(pool.query(text, [id]).then(() => void latencies[traffic].push((performance.now() - started) / 1000)));
    };
    const timer = setInterval(() => (send("read"), send("write")), 1000 / PER_SECOND);

    const reader = new Client(target());
    const migration = new Client(target());
    await Promise.all([reader.connect(), migration.connect()]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const reading = slowQuery ? reader.query(`SELECT pg_sleep(${slowQuery}) FROM (SELECT 1 FROM orders LIMIT 1) one`) : undefined;
    if (slowQuery) await new Promise((resolve) => setTimeout(resolve, 100));

    const started = performance.now();
    for (const statement of sql.split("; ")) {
      for (;;) {
        try {
          await migration.query(statement);
          break;
        } catch (error) {
          if (!String(error).includes("lock timeout")) throw error;
          await new Promise((resolve) => setTimeout(resolve, 10_000));
        }
      }
    }
    const seconds = (performance.now() - started) / 1000;
    await reading;
    await new Promise((resolve) => setTimeout(resolve, 300));
    clearInterval(timer);
    await Promise.all(inFlight);
    await Promise.all([reader.end(), migration.end()]);

    const load: Workload = {
      tables: { orders: { rows: ROWS, readsPerSecond: PER_SECOND, writesPerSecond: PER_SECOND } },
      rowBytes: 200,
      indexesPerTable: name === "ALTER COLUMN TYPE" ? 3 : 1,
      slowestQuerySeconds: slowQuery ? slowQuery - 0.1 : 0,
      connections: CONNECTIONS,
    };
    const predicted = simulate(schedule(analyzeSql(sql), load, "fast"), load);
    const longest = (traffic: TrafficClass) => Math.max(0, ...latencies[traffic]);
    const expected = (traffic: TrafficClass) => predicted.streams.find((stream) => stream.traffic === traffic)!.longestWait;
    const round = (value: number) => Math.round(value * 100) / 100;
    results.push({
      migration: name,
      "ran (s)": round(seconds),
      "ran, predicted": round(predicted.schedule.end),
      "read wait": round(longest("read")),
      "read wait, predicted": round(expected("read")),
      "write wait": round(longest("write")),
      "write wait, predicted": round(expected("write")),
    });

    for (const traffic of ["read", "write"] as const) {
      // Who gets blocked must match exactly; how long is an estimate.
      expect(longest(traffic) > 0.5, `${traffic}s blocked`).toBe(expected(traffic) > 0.5);
    }
  });
});
