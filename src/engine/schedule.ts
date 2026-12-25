import { estimateSeconds } from "./cost";
import { blocks, conflicts, effectiveMode, TRAFFIC_LOCK } from "./locks";
import type { Analysis, AnalyzedStatement, Pace, TableLock, TrafficClass, Workload } from "./types";

/** A migration that hits lock_timeout is assumed to be run again after this pause. */
export const RETRY_PAUSE_SECONDS = 10;

/** A stretch of time in which some traffic cannot get through to a table. */
export interface BlockedWindow {
  table: string;
  traffic: TrafficClass;
  from: number;
  /** When blocked requests are let through again. */
  until: number;
  /** "waiting": the statement does not have its lock yet but already holds up the queue. */
  cause: "waiting" | "holding";
  statement: number;
  /**
   * Bulk updates lock rows one by one: the blocked share climbs from 0 at `from`
   * to `share` at `fullAt` and stays there. Table locks block everything at once.
   */
  share: number;
  fullAt: number;
}

export interface StatementRun {
  /** Every attempt that gave up because of lock_timeout, then the one that worked. */
  attempts: { from: number; to: number }[];
  /** When the lock was granted and the work started. Undefined if it never was. */
  startedAt?: number;
  finishedAt?: number;
  /** When its locks were released: at once, or when the transaction ended. */
  releasedAt?: number;
  status: "done" | "failed" | "not-run";
  error?: string;
}

export interface Schedule {
  runs: StatementRun[];
  windows: BlockedWindow[];
  /** When the last statement finished or the migration stopped. */
  end: number;
  retries: number;
}

const TRAFFIC: TrafficClass[] = ["read", "write"];

/**
 * Plays the migration against one slow query that is already reading every table
 * involved. Time zero is when the first statement is sent.
 */
export function schedule(analysis: Analysis, workload: Workload, pace: Pace = "typical"): Schedule {
  const runs: StatementRun[] = analysis.statements.map(() => ({ attempts: [], status: "not-run" }));
  const windows: BlockedWindow[] = [];
  const slowQueryEnds = workload.slowestQuerySeconds;
  let clock = 0;
  let retries = 0;
  let sessionTimeout: number | null = null;

  for (const unit of analysis.units) {
    const indexes = Array.from({ length: unit.to - unit.from + 1 }, (_, i) => unit.from + i);
    let failed = false;

    for (;;) {
      const held: { lock: TableLock; since: number; statement: number }[] = [];
      const updates: Omit<BlockedWindow, "until">[] = [];
      let timeout: number | null = sessionTimeout;
      let sessionAfter: number | null = sessionTimeout;
      let timedOut = false;
      failed = false;

      for (const index of indexes) {
        const statement = analysis.statements[index];
        const run = runs[index];
        if (statement.lockTimeout) {
          timeout = statement.lockTimeout.seconds;
          if (!statement.lockTimeout.local) sessionAfter = timeout;
        }

        const waitsForSlowQuery =
          clock < slowQueryEnds &&
          !statement.error &&
          statement.locks.some(
            (lock) =>
              conflicts(effectiveMode(lock), TRAFFIC_LOCK.read) &&
              !held.some((item) => item.lock.table === lock.table && blocks(item.lock, "read")),
          );
        const attempt = { from: clock, to: clock };
        run.attempts.push(attempt);
        if (waitsForSlowQuery) {
          timedOut = timeout !== null && slowQueryEnds - clock > timeout;
          attempt.to = timedOut ? clock + timeout! : slowQueryEnds;
          windows.push(...blockedBy(statement.locks, clock, attempt.to, "waiting", index));
          clock = attempt.to;
          if (timedOut) break;
        }

        for (const lock of statement.locks) held.push({ lock, since: clock, statement: index });
        run.startedAt = clock;
        clock += estimateSeconds(statement.error ? [] : statement.work, workload, pace);

        // Background statements finish only once older queries have gone away.
        if (waitsForOldQueries(statement) && clock < slowQueryEnds && !statement.error) {
          if (timeout !== null && slowQueryEnds - clock > timeout) {
            clock += timeout;
            run.error = "canceling statement due to lock timeout";
          } else {
            clock = slowQueryEnds;
          }
        }
        run.error ??= statement.error;
        run.finishedAt = clock;
        run.status = run.error ? "failed" : "done";
        for (const item of statement.work) {
          if (item.kind !== "row-write") continue;
          const rows = workload.tables[item.table]?.rows ?? 0;
          const share = rows === 0 ? 0 : item.rows === "all" ? 1 : Math.min(1, item.rows / rows);
          updates.push({ table: item.table, traffic: "write", from: run.startedAt, fullAt: clock, share, cause: "holding", statement: index });
        }
        if (run.error) {
          failed = true;
          break;
        }
      }

      for (const { lock, since, statement } of held) windows.push(...blockedBy([lock], since, clock, "holding", statement));
      for (const update of updates) windows.push({ ...update, until: clock });
      for (const index of indexes) if (runs[index].finishedAt !== undefined) runs[index].releasedAt = clock;

      if (!timedOut) {
        sessionTimeout = sessionAfter;
        break;
      }
      // The whole transaction rolled back, so everything in it runs again.
      retries++;
      clock += RETRY_PAUSE_SECONDS;
      for (const index of indexes) {
        const { attempts } = runs[index];
        runs[index] = { attempts, status: "not-run" };
      }
    }
    if (failed) break;
  }
  return { runs, windows: windows.filter((window) => window.until > window.from && window.share > 0), end: clock, retries };
}

function waitsForOldQueries(statement: AnalyzedStatement): boolean {
  return !statement.allowedInTransaction && statement.topic === "background" && !("VacuumStmt" in statement.node);
}

function blockedBy(
  locks: TableLock[],
  from: number,
  until: number,
  cause: BlockedWindow["cause"],
  statement: number,
): BlockedWindow[] {
  return locks.flatMap((lock) =>
    TRAFFIC.filter((traffic) => blocks(lock, traffic)).map((traffic) => ({
      table: lock.table,
      traffic,
      from,
      until,
      cause,
      statement,
      share: 1,
      fullAt: from,
    })),
  );
}
