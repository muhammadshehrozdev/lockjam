import { LEAD_SECONDS, type Simulation } from "@/engine/simulate";
import type { TrafficClass } from "@/engine/types";

/** Seconds of animation for one full run, whatever the real time span. */
export const PLAY_SECONDS = 12;
/** Seconds of animation a car needs to cross the road at full speed. */
const CROSSING_SECONDS = 1.7;
const FADE_SECONDS = 0.5;
export const CAR_PITCH = 17;
const ROWS = 2;
/** Free-flowing traffic fills at most this share of the road. */
const FREE_FLOW = 0.35;
const MAX_CARS = 1500;

/** One drawn car. It stands for several requests that share the same fate. */
interface Car {
  arrival: number;
  leaves: number;
  failed: boolean;
  /** Cars in the same row that leave the queue at the same moment, ahead of this one. */
  slot: number;
}

export interface PlacedCar {
  x: number;
  row: number;
  failed: boolean;
  opacity: number;
}

export interface Clock {
  start: number;
  end: number;
}

/** Both roads run on the same clock, or the comparison would be meaningless. */
export function sharedClock(simulations: Simulation[]): Clock {
  return { start: -LEAD_SECONDS, end: Math.max(...simulations.map((simulation) => simulation.end)) };
}

const rateOf = (simulation: Simulation, traffic: TrafficClass) =>
  simulation.streams.reduce((sum, stream) => sum + (stream.traffic === traffic ? stream.perSecond : 0), 0);

/** When only some writes are caught, those pull over to one row so the rest can pass. */
const pullsOver = (simulation: Simulation, traffic: TrafficClass) =>
  simulation.schedule.windows.some(
    ({ traffic: kind, from, fullAt }) => kind === traffic && fullAt > from && simulation.blockedShareAt((from + fullAt) / 2)[traffic] < 1,
  );

/**
 * How many requests one car stands for: enough that the longest queue just fits
 * on the road, and that normal traffic leaves gaps. Shared by both roads.
 */
export function requestsPerCar(simulations: Simulation[], clock: Clock, gateX: number): number {
  const capacity = Math.max(4, Math.floor(gateX / CAR_PITCH) * ROWS);
  const duration = clock.end - clock.start;
  const crossing = (CROSSING_SECONDS * duration) / PLAY_SECONDS;
  let scale = 1e-9;
  for (const simulation of simulations) {
    // Queues are longest just before a block ends.
    const peaks = new Set(simulation.streams.flatMap((stream) => stream.regions.map((region) => region.until - 1e-6)));
    for (const traffic of ["read", "write"] as const) {
      const rate = rateOf(simulation, traffic);
      scale = Math.max(scale, (rate * crossing) / (capacity * FREE_FLOW), (rate * duration) / MAX_CARS);
      const room = pullsOver(simulation, traffic) ? capacity / ROWS : capacity;
      for (const peak of peaks) scale = Math.max(scale, simulation.waitingAt(peak)[traffic] / (room * 0.96));
    }
  }
  return scale;
}

/** The cars of one lane, ready to be placed at any moment. */
export class Lane {
  private readonly rows: Car[][] = Array.from({ length: ROWS }, () => []);
  private readonly speed: number;
  private readonly fade: number;

  constructor(
    simulation: Simulation,
    traffic: TrafficClass,
    clock: Clock,
    perCar: number,
    private readonly gateX: number,
    private readonly roadEnd: number,
  ) {
    const secondsPerFrameSecond = (clock.end - clock.start) / PLAY_SECONDS;
    this.speed = roadEnd / (CROSSING_SECONDS * secondsPerFrameSecond);
    this.fade = FADE_SECONDS * secondsPerFrameSecond;

    const streams = simulation.streams.flatMap((stream, index) =>
      stream.traffic === traffic && stream.perSecond > 0 ? [{ index, perSecond: stream.perSecond }] : [],
    );
    const rate = streams.reduce((sum, stream) => sum + stream.perSecond, 0);
    if (rate === 0) return;
    const pullOver = pullsOver(simulation, traffic);
    const gap = perCar / rate;
    const last = clock.end + roadEnd / this.speed;
    for (let i = 0; clock.start + i * gap < last; i++) {
      const arrival = clock.start + i * gap;
      const stream = pick(streams, rate, spread(i, 0.7548776662));
      const fate = simulation.fate(stream, arrival, spread(i, 0.5698402909));
      const waits = fate.at > arrival;
      const row = this.rows[pullOver ? (waits ? 1 : 0) : i % ROWS];
      const failed = fate.outcome === "timed-out";
      const ahead = row.at(-1);
      const slot = !failed && waits && ahead && !ahead.failed && ahead.leaves === fate.at ? ahead.slot + 1 : 0;
      row.push({ arrival, leaves: fate.at, failed, slot });
    }
  }

  /** Where every visible car is at a moment. Depends only on the time, so it can be scrubbed. */
  place(time: number): PlacedCar[] {
    const placed: PlacedCar[] = [];
    this.rows.forEach((cars, row) => {
      let limit = Infinity;
      for (const car of cars) {
        if (car.failed && time >= car.leaves) {
          const gone = (time - car.leaves) / this.fade;
          if (gone < 1) placed.push({ x: this.gateX, row, failed: true, opacity: 1 - gone });
          continue;
        }
        const free =
          time < car.arrival
            ? this.gateX - (car.arrival - time) * this.speed
            : time < car.leaves
              ? this.gateX
              : this.gateX - car.slot * CAR_PITCH + (time - car.leaves) * this.speed;
        const x = Math.min(free, limit - CAR_PITCH);
        limit = x;
        if (x < -CAR_PITCH) break;
        if (x <= this.roadEnd) placed.push({ x, row, failed: false, opacity: 1 });
      }
    });
    return placed;
  }
}

/** An evenly spread sequence between 0 and 1 that looks random but never changes. */
const spread = (i: number, step: number) => (0.5 + i * step) % 1;

function pick(streams: { index: number; perSecond: number }[], total: number, luck: number): number {
  let left = luck * total;
  for (const stream of streams) {
    left -= stream.perSecond;
    if (left < 0) return stream.index;
  }
  return streams.at(-1)!.index;
}
