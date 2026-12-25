import type { BlockedWindow, Schedule } from "./schedule";
import type { TrafficClass, Workload } from "./types";

/** Requests that wait longer than this fail, as they would behind a load balancer. */
export const REQUEST_TIMEOUT_SECONDS = 30;
/** Normal traffic shown before the migration starts. */
export const LEAD_SECONDS = 2;

/** A continuous stretch during which a stream of requests is at least partly blocked. */
export interface Region {
  from: number;
  until: number;
  /** True when requests wait only because every connection is taken. */
  onlyPool: boolean;
}

export interface Stream {
  table: string;
  traffic: TrafficClass;
  perSecond: number;
  regions: Region[];
  blockedSeconds: number;
  /** Requests that had to wait, including those that failed. */
  delayed: number;
  failed: number;
  longestWait: number;
}

export interface Fate {
  outcome: "served" | "timed-out";
  at: number;
}

export interface Simulation {
  schedule: Schedule;
  streams: Stream[];
  /** Stretches in which every database connection was taken. */
  poolExhausted: { from: number; until: number }[];
  delayed: number;
  failed: number;
  longestWait: number;
  /** The clock runs from -LEAD_SECONDS to here. */
  end: number;
  /** How many requests are waiting at a moment, by kind. */
  waitingAt(time: number): Record<TrafficClass, number>;
  /** The share of reads and writes that cannot get through at a moment, 0 to 1. */
  blockedShareAt(time: number): Record<TrafficClass, number>;
  /** How many requests have failed up to a moment. */
  failedBy(time: number): number;
  /** What happens to a request. `luck` (0 to 1) decides whether it needs a locked row. */
  fate(stream: number, arrival: number, luck: number): Fate;
}

/**
 * Traffic is treated as a steady flow, so totals are exact areas rather than
 * samples: a full block of length T at rate r delays r * T requests.
 */
export function simulate(schedule: Schedule, workload: Workload): Simulation {
  const keys = Object.entries(workload.tables).flatMap(([table, profile]) => [
    { table, traffic: "read" as const, perSecond: profile.readsPerSecond },
    { table, traffic: "write" as const, perSecond: profile.writesPerSecond },
  ]);

  const windows = Map.groupBy(schedule.windows, (window) => `${window.traffic} ${window.table}`);
  const flows = keys.map((key) => ({ ...key, share: new BlockedShare(windows.get(`${key.traffic} ${key.table}`) ?? []) }));
  const poolExhausted = findPoolExhaustion(flows, workload.connections);
  const blocked = flows.map((flow) => ({ ...flow, share: flow.share.withPool(poolExhausted) }));

  const streams = blocked.map(({ table, traffic, perSecond, share }): Stream => {
    const waits = perSecond > 0 ? share.regions.map((region) => region.until - region.from) : [];
    return {
      table,
      traffic,
      perSecond,
      regions: share.regions,
      blockedSeconds: share.regions.reduce((sum, region) => sum + region.until - region.from, 0),
      delayed: perSecond * share.regions.reduce((sum, { from, until }) => sum + share.area(from, until), 0),
      failed: perSecond * share.failedArea(Infinity),
      longestWait: Math.min(REQUEST_TIMEOUT_SECONDS, Math.max(0, ...waits)),
    };
  });

  const last = Math.max(schedule.end, ...streams.flatMap((stream) => stream.regions.map((region) => region.until)));
  return {
    schedule,
    streams,
    poolExhausted,
    delayed: streams.reduce((sum, stream) => sum + stream.delayed, 0),
    failed: streams.reduce((sum, stream) => sum + stream.failed, 0),
    longestWait: Math.max(0, ...streams.map((stream) => stream.longestWait)),
    end: last + Math.max(3, last * 0.12),
    waitingAt(time) {
      const waiting = { read: 0, write: 0 };
      for (const { traffic, perSecond, share } of blocked) waiting[traffic] += perSecond * share.waitingArea(time);
      return waiting;
    },
    blockedShareAt(time) {
      const most = { read: 0, write: 0 };
      for (const { traffic, share } of blocked) most[traffic] = Math.max(most[traffic], share.at(time));
      return most;
    },
    failedBy(time) {
      return blocked.reduce((sum, { perSecond, share }) => sum + perSecond * share.failedArea(time), 0);
    },
    fate(stream, arrival, luck) {
      const { share } = blocked[stream];
      const region = share.regionAt(arrival);
      if (!region || luck >= share.at(arrival)) return { outcome: "served", at: arrival };
      return region.until - arrival > REQUEST_TIMEOUT_SECONDS
        ? { outcome: "timed-out", at: arrival + REQUEST_TIMEOUT_SECONDS }
        : { outcome: "served", at: region.until };
    },
  };
}

type Window = Pick<BlockedWindow, "from" | "until" | "fullAt" | "share">;

/** Between two neighbouring points the blocked share is a straight line. */
interface Segment {
  from: number;
  until: number;
  /** The share at `from`, and how fast it changes. */
  share: number;
  slope: number;
  /** The integral of the share up to `from`. */
  areaBefore: number;
}

/**
 * The share of one stream that is blocked, as a function of time. Everything is
 * worked out once, so each question afterwards is a binary search.
 */
class BlockedShare {
  readonly regions: Region[] = [];
  private readonly segments: Segment[] = [];
  /** For each region, the failed area of all regions before it. */
  private readonly failedBefore: number[] = [];

  constructor(
    private readonly windows: Window[],
    pool: Window[] = [],
  ) {
    const all = [...windows.map((window) => ({ window, isPool: false })), ...pool.map((window) => ({ window, isPool: true }))];
    all.sort((a, b) => a.window.from - b.window.from);
    for (const { window, isPool } of all) {
      const current = this.regions.at(-1);
      if (current && window.from <= current.until) {
        current.until = Math.max(current.until, window.until);
        current.onlyPool &&= isPool;
      } else {
        this.regions.push({ from: window.from, until: window.until, onlyPool: isPool });
      }
    }
    this.buildSegments(all.map(({ window }) => window));
    let failed = 0;
    for (const region of this.regions) {
      this.failedBefore.push(failed);
      failed += this.failedInRegion(region, region.until);
    }
  }

  private buildSegments(windows: Window[]) {
    const points = [...new Set(windows.flatMap((window) => [window.from, window.fullAt, window.until]))].sort((a, b) => a - b);
    let open: Window[] = [];
    let next = 0;
    let areaBefore = 0;
    for (let i = 1; i < points.length; i++) {
      const [from, until] = [points[i - 1], points[i]];
      while (next < windows.length && windows[next].from <= from) open.push(windows[next++]);
      open = open.filter((window) => window.until > from);
      // Two inner samples recover the straight line without touching its jumps.
      const width = until - from;
      const early = shareOf(open, from + width / 4);
      const late = shareOf(open, until - width / 4);
      const slope = (late - early) / (width / 2);
      this.segments.push({ from, until, share: early - (slope * width) / 4, slope, areaBefore });
      areaBefore += (width * (early + late)) / 2;
    }
  }

  withPool(intervals: { from: number; until: number }[]): BlockedShare {
    return new BlockedShare(this.windows, intervals.map(({ from, until }) => ({ from, until, fullAt: from, share: 1 })));
  }

  regionAt(time: number): Region | undefined {
    const region = this.regions[lastStarted(this.regions, time)];
    return region && time < region.until ? region : undefined;
  }

  at(time: number): number {
    const segment = this.segments[lastStarted(this.segments, time)];
    return segment && time < segment.until ? segment.share + segment.slope * (time - segment.from) : 0;
  }

  /** The integral of the blocked share between two moments. */
  area(from: number, until: number): number {
    return until <= from ? 0 : this.areaUntil(until) - this.areaUntil(from);
  }

  private areaUntil(time: number): number {
    const segment = this.segments[lastStarted(this.segments, time)];
    if (!segment) return 0;
    const width = Math.min(time, segment.until) - segment.from;
    return segment.areaBefore + width * (segment.share + (segment.slope * width) / 2);
  }

  /** Arrivals still waiting at a moment, per request per second of traffic. */
  waitingArea(time: number): number {
    const region = this.regionAt(time);
    return region ? this.area(Math.max(region.from, time - REQUEST_TIMEOUT_SECONDS), time) : 0;
  }

  /** Arrivals that have timed out by a moment, per request per second of traffic. */
  failedArea(time: number): number {
    const index = lastStarted(this.regions, time);
    return index < 0 ? 0 : this.failedBefore[index] + this.failedInRegion(this.regions[index], time);
  }

  private failedInRegion({ from, until }: Region, time: number): number {
    return this.area(from, Math.min(time, until) - REQUEST_TIMEOUT_SECONDS);
  }
}

function shareOf(windows: Window[], time: number): number {
  let share = 0;
  for (const window of windows) {
    const progress = time >= window.fullAt ? 1 : (time - window.from) / (window.fullAt - window.from);
    share = Math.max(share, window.share * progress);
  }
  return share;
}

/** The index of the last item that starts at or before a moment, or -1. */
function lastStarted(items: { from: number }[], time: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].from <= time) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** Every waiting request holds a connection. Once all are taken, nobody gets in. */
function findPoolExhaustion(
  flows: { perSecond: number; share: BlockedShare }[],
  connections: number,
): { from: number; until: number }[] {
  const active = flows.filter((flow) => flow.perSecond > 0 && flow.share.regions.length > 0);
  const edges = [...new Set(active.flatMap(({ share }) => share.regions.flatMap(({ from, until }) => [from, until])))].sort((a, b) => a - b);

  const intervals: { from: number; until: number }[] = [];
  for (let i = 1; i < edges.length; i++) {
    // Between edges nobody is let through, so the number waiting only grows (or
    // levels off once timeouts match arrivals). One crossing is enough.
    const [start, stop] = [edges[i - 1], edges[i]];
    const held = active.filter(({ share }) => share.regionAt((start + stop) / 2));
    const waiting = (time: number) => held.reduce((sum, { perSecond, share }) => sum + perSecond * share.waitingArea(time), 0);
    const justBefore = stop - (stop - start) * 1e-9;
    if (waiting(justBefore) < connections) continue;
    let low = start;
    let high = justBefore;
    for (let step = 0; step < 50; step++) {
      const middle = (low + high) / 2;
      if (waiting(middle) >= connections) high = middle;
      else low = middle;
    }
    const previous = intervals.at(-1);
    if (previous && high - previous.until < 1e-6) previous.until = stop;
    else intervals.push({ from: high, until: stop });
  }
  return intervals;
}
