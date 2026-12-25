import { analyze } from "@/engine/analyze";
import { parseSql } from "@/engine/parse";
import type { Analysis } from "@/engine/types";

export function analyzeSql(sql: string, wrapInTransaction = false): Analysis {
  const outcome = parseSql(sql);
  if (!outcome.ok) throw new Error(`${outcome.message}\n${sql}`);
  return analyze(outcome.statements, { wrapInTransaction });
}
