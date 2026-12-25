import type { Pace, Work, Workload } from "./types";

interface Rates {
  /** Bytes per second when reading a table to check it. */
  scan: number;
  /** Bytes per second when writing a new copy of a table. */
  rewrite: number;
  /** Seconds per row to sort and write one index. */
  indexRow: number;
  /** Seconds per row to update it, including its indexes. */
  updateRow: number;
  /** How much longer CREATE INDEX CONCURRENTLY takes than a plain build. */
  concurrently: number;
  /** Seconds for a change that only touches the catalog. */
  instant: number;
}

/**
 * "fast" was measured on Postgres 16 with 4 CPUs, a local SSD and 4 million rows
 * in memory. "typical" and "slow" are assumptions, not measurements: a mid-size
 * cloud database reading from network disks.
 */
export const RATES: Record<Pace, Rates> = {
  fast: { scan: 2e9, rewrite: 2e8, indexRow: 0.4e-6, updateRow: 6e-6, concurrently: 1.4, instant: 0.005 },
  typical: { scan: 3e8, rewrite: 1e8, indexRow: 1e-6, updateRow: 1e-5, concurrently: 2, instant: 0.02 },
  slow: { scan: 1.2e8, rewrite: 5e7, indexRow: 2.5e-6, updateRow: 2.5e-5, concurrently: 3, instant: 0.1 },
};

/** Estimated seconds for a statement's work, not counting time spent waiting for locks. */
export function estimateSeconds(work: Work[], workload: Workload, pace: Pace): number {
  const rates = RATES[pace];
  return work.reduce((total, item) => {
    const rows = workload.tables[item.table]?.rows ?? 0;
    const bytes = rows * workload.rowBytes;
    switch (item.kind) {
      case "scan":
        return total + bytes / rates.scan;
      case "rewrite":
        return total + bytes / rates.rewrite + workload.indexesPerTable * rows * rates.indexRow;
      case "index-build": {
        const indexes = item.indexes === "all" ? workload.indexesPerTable : 1;
        const seconds = indexes * (bytes / rates.scan + rows * rates.indexRow);
        return total + seconds * (item.concurrent ? rates.concurrently : 1);
      }
      case "row-write":
        return total + Math.min(rows, item.rows === "all" ? rows : item.rows) * rates.updateRow;
    }
  }, rates.instant);
}
