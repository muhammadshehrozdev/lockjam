import type { Node } from "@pgsql/types";

/** The eight table-level lock modes, weakest first. */
export const LOCK_MODES = [
  "ACCESS SHARE",
  "ROW SHARE",
  "ROW EXCLUSIVE",
  "SHARE UPDATE EXCLUSIVE",
  "SHARE",
  "SHARE ROW EXCLUSIVE",
  "EXCLUSIVE",
  "ACCESS EXCLUSIVE",
] as const;
export type LockMode = (typeof LOCK_MODES)[number];

export type TrafficClass = "read" | "write";

export interface ParsedStatement {
  node: Node;
  /** The statement's own text, without leading comments or the semicolon. */
  sql: string;
  /** Character offsets into the original text. */
  start: number;
  end: number;
  /** 1-based line where the statement starts. */
  line: number;
}

export interface TableLock {
  table: string;
  mode: LockMode;
  /**
   * REINDEX locks the index itself with ACCESS EXCLUSIVE. Every query on the
   * table has to open that index to plan, so reads stop too.
   */
  alsoBlocksReads?: boolean;
}

/** What Postgres has to do while it holds the lock. This decides how long it takes. */
export type Work =
  /** Foreign keys are checked in a pass of their own; other checks share one. */
  | { kind: "scan"; table: string; foreignKey?: boolean }
  | { kind: "rewrite"; table: string }
  | { kind: "index-build"; table: string; concurrent: boolean; indexes: 1 | "all" }
  | { kind: "row-write"; table: string; rows: number | "all" };

export type Topic =
  | "rewrite"
  | "scan"
  | "index-build"
  | "brief-lock"
  | "foreign-key"
  | "backfill"
  | "background"
  | "new-table"
  | "setting"
  | "transaction"
  | "no-impact"
  | "not-modelled";

export interface AnalyzedStatement extends ParsedStatement {
  topic: Topic;
  /** Short name for the statement, such as "Add a foreign key". */
  title: string;
  /** Why it behaves the way it does, in plain words. */
  why: string;
  notes: string[];
  locks: TableLock[];
  work: Work[];
  /** False for statements Postgres refuses to run inside a transaction. */
  allowedInTransaction: boolean;
  /** Set when Postgres would reject the statement. */
  error?: string;
  /** Set by `SET lock_timeout`. Null means wait forever. */
  lockTimeout?: { seconds: number | null; local: boolean };
}

export interface Analysis {
  statements: AnalyzedStatement[];
  /** Runs of statements that commit together, as [first, last] indexes. */
  units: { from: number; to: number; transaction: boolean }[];
  /** Tables that existed before the migration, in order of appearance. */
  tables: string[];
}

export interface TableProfile {
  rows: number;
  readsPerSecond: number;
  writesPerSecond: number;
}

export interface Workload {
  tables: Record<string, TableProfile>;
  /** Average row size in bytes. */
  rowBytes: number;
  /** Indexes on each table; a rewrite has to rebuild all of them. */
  indexesPerTable: number;
  /** Seconds left on the slowest query already reading these tables. */
  slowestQuerySeconds: number;
  /** Database connections the application can use at once. */
  connections: number;
}

export type Pace = "fast" | "typical" | "slow";
