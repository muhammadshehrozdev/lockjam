import { beforeAll, describe, expect, it } from "vitest";
import { loadParser, parseSql } from "@/engine/parse";

beforeAll(() => loadParser());

const statements = (sql: string) => {
  const outcome = parseSql(sql);
  if (!outcome.ok) throw new Error(outcome.message);
  return outcome.statements;
};

describe("parseSql", () => {
  it("splits statements and keeps their position", () => {
    const sql = "SELECT 1;\n\n-- why\nALTER TABLE o ADD a int;";
    const [, alter] = statements(sql);
    expect(alter.sql).toBe("ALTER TABLE o ADD a int");
    expect(alter.line).toBe(4);
    expect(sql.slice(alter.start, alter.end)).toBe(alter.sql);
  });

  it("keeps positions right after multi-byte characters", () => {
    const sql = "-- héllo ✓ 🚀\nSELECT 'é';\n/* a /* b */ c */ SELECT 2";
    const [first, second] = statements(sql);
    expect(first.sql).toBe("SELECT 'é'");
    expect(second.sql).toBe("SELECT 2");
    expect(second.line).toBe(3);
  });

  it.each(["", "   \n", "-- only a comment", ";;"])("returns nothing for %j", (sql) => {
    expect(statements(sql)).toEqual([]);
  });

  it("reports the line of a syntax error", () => {
    const outcome = parseSql("SELECT 1;\n-- é✓\nALTER TABL o");
    expect(outcome).toMatchObject({ ok: false, line: 3 });
    if (!outcome.ok) expect(outcome.message).toContain("TABL");
  });

  it("still works after a syntax error", () => {
    parseSql("nope");
    expect(statements("SELECT 1")).toHaveLength(1);
  });
});
