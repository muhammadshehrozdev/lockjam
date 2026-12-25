import { LOCK_MODES, type LockMode, type TableLock, type TrafficClass } from "./types";

/**
 * Which modes each lock mode conflicts with.
 * Source: Postgres manual, "Explicit Locking", table 13.2.
 */
const CONFLICTS: Record<LockMode, readonly LockMode[]> = {
  "ACCESS SHARE": ["ACCESS EXCLUSIVE"],
  "ROW SHARE": ["EXCLUSIVE", "ACCESS EXCLUSIVE"],
  "ROW EXCLUSIVE": ["SHARE", "SHARE ROW EXCLUSIVE", "EXCLUSIVE", "ACCESS EXCLUSIVE"],
  "SHARE UPDATE EXCLUSIVE": [
    "SHARE UPDATE EXCLUSIVE",
    "SHARE",
    "SHARE ROW EXCLUSIVE",
    "EXCLUSIVE",
    "ACCESS EXCLUSIVE",
  ],
  SHARE: [
    "ROW EXCLUSIVE",
    "SHARE UPDATE EXCLUSIVE",
    "SHARE ROW EXCLUSIVE",
    "EXCLUSIVE",
    "ACCESS EXCLUSIVE",
  ],
  "SHARE ROW EXCLUSIVE": [
    "ROW EXCLUSIVE",
    "SHARE UPDATE EXCLUSIVE",
    "SHARE",
    "SHARE ROW EXCLUSIVE",
    "EXCLUSIVE",
    "ACCESS EXCLUSIVE",
  ],
  EXCLUSIVE: LOCK_MODES.filter((mode) => mode !== "ACCESS SHARE"),
  "ACCESS EXCLUSIVE": LOCK_MODES,
};

/** The lock an ordinary SELECT, or an ordinary INSERT/UPDATE/DELETE, takes. */
export const TRAFFIC_LOCK: Record<TrafficClass, LockMode> = {
  read: "ACCESS SHARE",
  write: "ROW EXCLUSIVE",
};

export function conflicts(a: LockMode, b: LockMode): boolean {
  return CONFLICTS[a].includes(b);
}

export function strength(mode: LockMode): number {
  return LOCK_MODES.indexOf(mode);
}

export function stronger(a: LockMode, b: LockMode): LockMode {
  return strength(a) >= strength(b) ? a : b;
}

/** The mode that decides who is blocked, once locked indexes are taken into account. */
export function effectiveMode(lock: TableLock): LockMode {
  return lock.alsoBlocksReads ? "ACCESS EXCLUSIVE" : lock.mode;
}

export function blocks(lock: TableLock, traffic: TrafficClass): boolean {
  return conflicts(effectiveMode(lock), TRAFFIC_LOCK[traffic]);
}
