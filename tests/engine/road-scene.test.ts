import { beforeAll, describe, expect, it } from "vitest";
import { createReport } from "@/engine";
import { loadParser, parseSql } from "@/engine/parse";
import { EXAMPLES, settingsFor } from "@/lib/examples";
import { CAR_PITCH, Lane, requestsPerCar, sharedClock } from "@/lib/road-scene";

beforeAll(() => loadParser());

const GATE = 800;
const END = 1000;

function scene(id: string) {
  const example = EXAMPLES.find((item) => item.id === id)!;
  const outcome = parseSql(example.sql);
  if (!outcome.ok) throw new Error(outcome.message);
  const { yours, safer } = createReport(outcome.statements, settingsFor(example));
  const simulations = [yours.results.typical, safer!.results.typical];
  const clock = sharedClock(simulations);
  const perCar = requestsPerCar(simulations, clock, GATE);
  const lane = (simulation: (typeof simulations)[number], traffic: "read" | "write") =>
    new Lane(simulation, traffic, clock, perCar, GATE, END);
  return { simulations, clock, perCar, lane };
}

describe("cars on the road", () => {
  it.each(EXAMPLES.map((example) => example.id))("never overlap or cross a closed gate: %s", (id) => {
    const { simulations, clock, lane } = scene(id);
    for (const simulation of simulations) {
      for (const traffic of ["read", "write"] as const) {
        const cars = lane(simulation, traffic);
        for (let step = 0; step <= 60; step++) {
          const time = clock.start + (step / 60) * (clock.end - clock.start);
          const placed = cars.place(time).filter((car) => !car.failed);
          for (const row of [0, 1]) {
            const xs = placed.filter((car) => car.row === row).map((car) => car.x);
            for (let i = 1; i < xs.length; i++) expect(xs[i - 1] - xs[i]).toBeGreaterThanOrEqual(CAR_PITCH - 1e-6);
          }
        }
      }
    }
  });

  it("queue up in proportion to the requests waiting", () => {
    const { simulations, perCar, lane } = scene("index");
    const [yours] = simulations;
    const time = yours.streams.find((stream) => stream.traffic === "write")!.regions[0].until - 0.01;
    const queued = lane(yours, "write").place(time).filter((car) => car.x <= GATE && !car.failed).length;
    const waiting = yours.waitingAt(time).write / perCar;
    expect(Math.abs(queued - waiting)).toBeLessThan(4 + waiting * 0.35);
  });

  it("keep a normal distance when nothing is blocked", () => {
    const { simulations, clock, lane } = scene("index");
    const placed = lane(simulations[1], "read").place((clock.start + clock.end) / 2);
    expect(placed.length).toBeGreaterThan(5);
    expect(placed.length).toBeLessThan((END / CAR_PITCH) * 2 * 0.5);
  });

  it("gives the same picture for the same moment", () => {
    const { simulations, lane } = scene("backfill");
    const cars = lane(simulations[0], "write");
    const first = cars.place(20);
    cars.place(3);
    expect(cars.place(20)).toEqual(first);
  });
});
