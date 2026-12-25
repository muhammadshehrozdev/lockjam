import { beforeAll, expect, it } from "vitest";
import { createReport, DEFAULT_SETTINGS } from "@/engine";
import { loadParser, parseSql } from "@/engine/parse";

beforeAll(() => loadParser());

it("stays quick for a migration with a thousand statements", () => {
  const kinds = [
    (i: number) => `ALTER TABLE t${i % 40} ADD COLUMN c${i} float NOT NULL DEFAULT random();`,
    (i: number) => `CREATE INDEX i${i} ON t${i % 40} (id);`,
    (i: number) => `CREATE TABLE new${i} (id int);`,
  ];
  const parsed = parseSql(Array.from({ length: 1000 }, (_, i) => kinds[i % 3](i)).join("\n"));
  if (!parsed.ok) throw new Error(parsed.message);
  const started = performance.now();
  const report = createReport(parsed.statements, DEFAULT_SETTINGS);
  const milliseconds = performance.now() - started;
  expect(report.yours.results.typical.failed).toBeGreaterThan(0);
  // Took 0.8 s when this was written. Generous, so a busy test machine does not fail it.
  expect(milliseconds).toBeLessThan(3000);
}, 30_000);
