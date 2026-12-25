import { beforeAll, describe, expect, it } from "vitest";
import { createReport, DEFAULT_SETTINGS, type Settings } from "@/engine";
import { formatCount, formatDuration } from "@/engine/format";
import { loadParser, parseSql } from "@/engine/parse";
import { compare } from "@/engine/verdict";
import { EXAMPLES, settingsFor } from "@/lib/examples";
import { decodeState, encodeState } from "@/lib/share";

beforeAll(() => loadParser());

function report(sql: string, settings: Partial<Settings> = {}) {
  const outcome = parseSql(sql);
  if (!outcome.ok) throw new Error(outcome.message);
  return createReport(outcome.statements, { ...DEFAULT_SETTINGS, ...settings });
}
const verdict = (sql: string, settings?: Partial<Settings>) => report(sql, settings).yours.verdict;

describe("the verdict", () => {
  it("says what stops, for how long, and that it spreads", () => {
    const { tone, headline, detail } = verdict("CREATE INDEX i ON orders (a)");
    expect(tone).toBe("jam");
    expect(headline).toBe("Writes to orders stop for about 35 s");
    expect(detail).toContain("every database connection is taken");
    expect(detail).toMatch(/the block lasts \d+ s to 1 min 25 s/);
  });

  it("says when nothing at all gets through", () => {
    expect(verdict("ALTER TABLE orders ALTER COLUMN a TYPE bigint").headline).toMatch(/^Nothing can use orders for about 1 min 45 s/);
    expect(verdict("ALTER TABLE orders ADD a int", { slowestQuerySeconds: 20 }).headline).toBe("Nothing can use orders for about 20 s");
  });

  it("counts repeated short pauses", () => {
    expect(verdict("SET lock_timeout = '2s'; ALTER TABLE orders ADD a int", { slowestQuerySeconds: 20 }).headline).toBe(
      "Traffic to orders pauses 2 times, up to 2 s each",
    );
  });

  it("describes a bulk update as piling up", () => {
    expect(verdict("UPDATE orders SET a = 1").headline).toMatch(/^Writes to orders pile up for about/);
  });

  it("is calm about harmless migrations", () => {
    expect(verdict("CREATE INDEX CONCURRENTLY i ON orders (a)")).toMatchObject({ tone: "clear", headline: "Nobody notices this migration" });
    expect(verdict("CREATE TABLE t (id int)").tone).toBe("clear");
  });

  it("reports what Postgres would refuse, with the line", () => {
    const { tone, headline, detail } = verdict("CREATE TABLE t (id int);\nCREATE INDEX CONCURRENTLY i ON orders (a);\nSELECT 1", { wrapInTransaction: true });
    expect([tone, headline]).toEqual(["refused", "Postgres stops at line 2"]);
    expect(detail).toBe("It says: cannot run inside a transaction block. Nothing after it runs.");
  });

  it("never calls unsimulated SQL safe", () => {
    const { tone, detail } = verdict("SELECT 1;\nDO $$ BEGIN END $$");
    expect(tone).not.toBe("clear");
    expect(detail).toContain("Line 2 is not simulated");
  });

  it("does not sound the alarm over a brief pause", () => {
    const { detail } = verdict("ALTER TABLE orders ADD a int", { slowestQuerySeconds: 2 });
    expect(detail).toBe("About 510 requests wait. Every database connection is taken for 2 s.");
  });

  it("compares the two versions", () => {
    const { yours, safer } = report("ALTER TABLE orders ADD a int", { slowestQuerySeconds: 60 });
    expect(compare(yours.results.typical, safer!.results.typical)).toBe(
      "About 2,500 requests wait instead of 15,000, and none time out instead of 7,500.",
    );
  });

  it("gets the grammar right for a single request", () => {
    const foreignKey = EXAMPLES.find((example) => example.id === "foreign-key")!;
    const { yours, safer } = report(foreignKey.sql, settingsFor(foreignKey));
    expect(compare(yours.results.typical, safer!.results.typical)).toMatch(/^1 request waits instead of 50,000, and none time out/);
  });

  it("does not claim an improvement when there is none", () => {
    const { yours, safer } = report("ALTER TABLE orders ADD a int", { slowestQuerySeconds: 0 });
    expect(compare(yours.results.typical, safer!.results.typical)).toBe("About 5 requests wait, the same as before.");
  });

  it("handles a table with no traffic", () => {
    const profiles = { orders: { rows: 1e9, readsPerSecond: 0, writesPerSecond: 0 } };
    expect(verdict("CREATE INDEX i ON orders (a)", { profiles }).tone).toBe("clear");
  });
});

describe("the examples", () => {
  it.each(EXAMPLES.map((example) => [example.name, example] as const))("%s jams, and the safer version does not", (_, example) => {
    const { yours, safer } = report(example.sql, settingsFor(example));
    expect(yours.verdict.tone).toBe("jam");
    expect(["clear", "brief"]).toContain(safer!.verdict.tone);
  });
});

describe("number formats", () => {
  it.each([
    [0.02, "a moment"], [0.5, "under a second"], [3.4, "3 s"], [33.3, "35 s"], [57.6, "1 min"], [83, "1 min 25 s"], [119, "2 min"],
    [1234, "21 min"], [3600, "1 h"], [7500, "2 h 5 min"], [1e6, "12 days"],
  ])("%d seconds is %s", (seconds, text) => expect(formatDuration(seconds)).toBe(text));

  it("rounds counts to two digits", () => {
    expect([0, 7, 96, 1234, 24917].map(formatCount)).toEqual(["0", "7", "96", "1,200", "25,000"]);
  });
});

describe("share links", () => {
  const state = { sql: "-- é 🚀\nSELECT 1;", settings: { ...DEFAULT_SETTINGS, profiles: { 'app."X"': { rows: 5, readsPerSecond: 1, writesPerSecond: 2 } } } };

  it("bring back exactly what was shared", async () => {
    const hash = await encodeState(state);
    expect(hash).toMatch(/^#v1=[\w-]+$/);
    expect(await decodeState(hash)).toEqual(state);
  });

  it.each(["", "#", "#v1=", "#v1=!!!", "#v1=AAAA", "#other"])("ignore %j", async (hash) => {
    expect(await decodeState(hash)).toBeNull();
  });

  it("correct out-of-range values", async () => {
    const bad = { sql: "SELECT 1", settings: { connections: -5, rowBytes: "x", slowestQuerySeconds: 1e99, profiles: { a: null, b: { rows: -1 } } } };
    const decoded = await decodeState(await encodeState(bad as never));
    expect(decoded!.settings).toMatchObject({
      connections: 1,
      rowBytes: 200,
      slowestQuerySeconds: 3600,
      profiles: { b: { rows: 0, readsPerSecond: 0, writesPerSecond: 0 } },
    });
  });
});
