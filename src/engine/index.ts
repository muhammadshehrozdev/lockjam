import { analyze } from "./analyze";
import { parseSql } from "./parse";
import { rewrite, type Rewrite } from "./rewrite";
import { schedule } from "./schedule";
import { simulate, type Simulation } from "./simulate";
import type { Analysis, Pace, ParsedStatement, TableProfile, Workload } from "./types";
import { judge, type Verdict } from "./verdict";

export const DEFAULT_PROFILE: TableProfile = { rows: 20_000_000, readsPerSecond: 200, writesPerSecond: 50 };

/** The settings a person can change. Tables they never touched use the default profile. */
export interface Settings {
  wrapInTransaction: boolean;
  profiles: Record<string, TableProfile>;
  rowBytes: number;
  indexesPerTable: number;
  slowestQuerySeconds: number;
  connections: number;
}

export const DEFAULT_SETTINGS: Settings = {
  wrapInTransaction: false,
  profiles: {},
  rowBytes: 200,
  indexesPerTable: 3,
  slowestQuerySeconds: 5,
  connections: 100,
};

export interface Version {
  analysis: Analysis;
  results: Record<Pace, Simulation>;
  verdict: Verdict;
}

export interface Report {
  yours: Version;
  /** Null when there is nothing to improve. */
  safer: Version | null;
  rewrite: Rewrite;
}

function runVersion(statements: ParsedStatement[], wrapInTransaction: boolean, settings: Settings): Version {
  const analysis = analyze(statements, { wrapInTransaction });
  const workload: Workload = {
    ...settings,
    tables: Object.fromEntries(analysis.tables.map((table) => [table, settings.profiles[table] ?? DEFAULT_PROFILE])),
  };
  const at = (pace: Pace) => simulate(schedule(analysis, workload, pace), workload);
  const results = { fast: at("fast"), typical: at("typical"), slow: at("slow") };
  return { analysis, results, verdict: judge(analysis, results) };
}

/**
 * Everything the page shows, from parsed SQL and settings.
 * `parse` is only used on SQL we generated ourselves.
 */
export function createReport(
  statements: ParsedStatement[],
  settings: Settings,
  parse: (sql: string) => ParsedStatement[] = parseOrThrow,
): Report {
  const yours = runVersion(statements, settings.wrapInTransaction, settings);
  const better = rewrite(yours.analysis);
  return {
    yours,
    safer: better.sql ? runVersion(parse(better.sql), better.wrapInTransaction, settings) : null,
    rewrite: better,
  };
}

function parseOrThrow(sql: string): ParsedStatement[] {
  const outcome = parseSql(sql);
  if (!outcome.ok) throw new Error(`The safer version does not parse: ${outcome.message}`);
  return outcome.statements;
}
