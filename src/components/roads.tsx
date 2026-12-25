"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import type { Report, Version } from "@/engine";
import { formatClock, formatCount, joinNames } from "@/engine/format";
import type { TrafficClass } from "@/engine/types";
import { phaseAt } from "@/lib/phase";
import { useIsPlaying, usePlaybackTime, useWidth, type Playback } from "@/lib/playback";
import { Lane, PLAY_SECONDS, requestsPerCar, type Clock } from "@/lib/road-scene";

const LANE_HEIGHT = 38;
const MEDIAN = 6;
const EDGE = 8;
const ROAD_HEIGHT = EDGE * 2 + LANE_HEIGHT * 2 + MEDIAN;
const TRAFFIC: TrafficClass[] = ["read", "write"];

interface Props {
  report: Report;
  clock: Clock;
  playback: Playback;
  stale: boolean;
}

export function Roads({ report, clock, playback, stale }: Props) {
  const [width, measure] = useWidth(1200);
  const gateX = Math.round(width * (width < 600 ? 0.72 : 0.8));
  const roadEnd = Math.round(width - (width < 600 ? 62 : 118));
  const versions = useMemo(
    () => [
      { name: "Your migration", version: report.yours },
      ...(report.safer ? [{ name: "Safer version", version: report.safer }] : []),
    ],
    [report],
  );
  const perCar = useMemo(
    () => requestsPerCar(versions.map(({ version }) => version.results.typical), clock, gateX),
    [versions, clock, gateX],
  );

  return (
    <section aria-label="Simulation" className="bg-asphalt pb-4 pt-5 text-white">
      <div ref={measure} className={`flex flex-col gap-5 transition-opacity ${stale ? "opacity-45" : ""}`}>
        {versions.map(({ name, version }) => (
          <Road key={name} name={name} version={version} {...{ clock, playback, perCar, width, gateX, roadEnd }} />
        ))}
      </div>
      <Controls clock={clock} playback={playback} perCar={perCar} />
    </section>
  );
}

interface RoadProps {
  name: string;
  version: Version;
  clock: Clock;
  playback: Playback;
  perCar: number;
  width: number;
  gateX: number;
  roadEnd: number;
}

function Road({ name, version, clock, playback, perCar, width, gateX, roadEnd }: RoadProps) {
  const time = usePlaybackTime(playback);
  const canvas = useRef<HTMLCanvasElement>(null);
  const simulation = version.results.typical;
  const { tables } = version.analysis;
  const label = tables.length === 0 ? "" : tables.length > 2 ? `${tables.length} tables` : joinNames(tables);
  const lanes = useMemo(
    () => TRAFFIC.map((traffic) => new Lane(simulation, traffic, clock, perCar, gateX, roadEnd)),
    [simulation, clock, perCar, gateX, roadEnd],
  );

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    const ratio = window.devicePixelRatio || 1;
    const [pixelWidth, pixelHeight] = [Math.round(width * ratio), Math.round(ROAD_HEIGHT * ratio)];
    if (canvas.current!.width !== pixelWidth || canvas.current!.height !== pixelHeight) {
      canvas.current!.width = pixelWidth;
      canvas.current!.height = pixelHeight;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawRoad(context, { lanes, time, closed: simulation.blockedShareAt(time), width, gateX, roadEnd, label });
  }, [lanes, simulation, time, width, gateX, roadEnd, label]);

  const waiting = simulation.waitingAt(time);
  const failed = simulation.failedBy(time);
  return (
    <div>
      <div className="gutter mb-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
        <strong className="text-lg font-extrabold">{name}</strong>
        {/* One line only: this text changes during playback and must not move the page. */}
        <span className="order-last col-span-2 truncate text-white/75 sm:order-none sm:col-span-1">{phaseAt(version, time)}</span>
        <p className="tabular-nums">
          <strong className="font-extrabold">{formatCount(waiting.read + waiting.write)}</strong> waiting
          {simulation.failed >= 1 && (
            <>
              , <strong className="font-extrabold">{formatCount(failed)}</strong> failed
            </>
          )}
        </p>
      </div>
      <canvas
        ref={canvas}
        role="img"
        aria-label={`${name}: ${version.verdict.headline}. ${version.verdict.detail}`}
        className="block w-full"
        style={{ height: ROAD_HEIGHT }}
      />
    </div>
  );
}

interface Scene {
  lanes: Lane[];
  time: number;
  closed: Record<TrafficClass, number>;
  width: number;
  gateX: number;
  roadEnd: number;
  label: string;
}

const CAR = { length: 13, height: 8 };
const COLORS = { read: "#3987e5", write: "#d95926", failed: "#ff4b3e" };

function drawRoad(context: CanvasRenderingContext2D, { lanes, time, closed, width, gateX, roadEnd, label }: Scene) {
  const font = getComputedStyle(context.canvas).fontFamily;
  context.fillStyle = "#1f2125";
  context.fillRect(0, 0, width, ROAD_HEIGHT);

  TRAFFIC.forEach((traffic, index) => {
    const top = EDGE + index * (LANE_HEIGHT + MEDIAN);
    context.fillStyle = "#3a3d44";
    context.fillRect(0, top, roadEnd + 20, LANE_HEIGHT);
    context.fillStyle = "rgb(255 255 255 / 0.28)";
    for (let x = 6; x < roadEnd; x += 30) context.fillRect(x, top + LANE_HEIGHT / 2 - 0.75, 14, 1.5);

    for (const car of lanes[index].place(time)) {
      const y = top + LANE_HEIGHT * (car.row === 0 ? 0.25 : 0.75) - CAR.height / 2;
      context.globalAlpha = car.opacity;
      context.fillStyle = car.failed ? COLORS.failed : COLORS[traffic];
      context.beginPath();
      context.roundRect(car.x - CAR.length, y + (car.failed ? (1 - car.opacity) * 10 : 0), CAR.length, CAR.height, 2.5);
      context.fill();
      context.fillStyle = "rgb(255 255 255 / 0.55)";
      context.fillRect(car.x - 5, y + 1.5 + (car.failed ? (1 - car.opacity) * 10 : 0), 2, CAR.height - 3);
    }
    context.globalAlpha = 1;

    // The lane's name sits on a plate, so cars can pass behind it and it stays readable.
    const name = traffic === "read" ? "Reads" : "Writes";
    context.font = `800 13px ${font}`;
    const plate = context.measureText(name).width + 14;
    const left = Math.max(16, (width - 1240) / 2);
    context.fillStyle = COLORS[traffic];
    context.beginPath();
    context.roundRect(left, top + LANE_HEIGHT / 2 - 10, plate, 20, 4);
    context.fill();
    context.fillStyle = "#fff";
    context.textBaseline = "middle";
    context.textAlign = "left";
    context.fillText(name, left + 7, top + LANE_HEIGHT / 2 + 1);

    drawBarrier(context, gateX + 5, top, closed[traffic]);
  });
  drawTable(context, roadEnd, width, label, font);
}

/** The arm swings across the lane; when only some rows are locked it closes part of the way. */
function drawBarrier(context: CanvasRenderingContext2D, x: number, top: number, closed: number) {
  const angle = (1 - closed) * (Math.PI / 2);
  context.save();
  context.translate(x, top - 1);
  context.rotate(-angle);
  const length = LANE_HEIGHT + 2;
  context.beginPath();
  context.roundRect(-3, 0, 6, length, 2);
  context.clip();
  context.fillStyle = "#fff";
  context.fillRect(-3, 0, 6, length);
  context.fillStyle = "#e0281c";
  for (let y = 0; y < length; y += 12) context.fillRect(-3, y, 6, 6);
  context.restore();
  context.fillStyle = "#ffc917";
  context.beginPath();
  context.arc(x, top - 1, 5, 0, Math.PI * 2);
  context.fill();
}

/** The table that all this traffic is trying to reach. */
function drawTable(context: CanvasRenderingContext2D, left: number, width: number, label: string, font: string) {
  const space = width - left;
  const half = Math.min(30, space / 2 - 8);
  const center = left + space / 2;
  const layers = 3;
  const height = 15;
  const top = ROAD_HEIGHT / 2 - (layers * height) / 2 - 6;
  for (let layer = layers - 1; layer >= 0; layer--) {
    const y = top + layer * height;
    context.fillStyle = "#d8dade";
    context.beginPath();
    context.ellipse(center, y + height - 2, half, 7, 0, 0, Math.PI);
    context.lineTo(center - half, y);
    context.lineTo(center + half, y);
    context.closePath();
    context.fill();
    context.fillStyle = "#a9adb5";
    context.beginPath();
    context.ellipse(center, y + height - 2, half, 7, 0, 0, Math.PI / 2);
    context.lineTo(center, y);
    context.lineTo(center + half, y);
    context.closePath();
    context.fill();
    context.fillStyle = "#fff";
    context.beginPath();
    context.ellipse(center, y, half, 7, 0, 0, Math.PI * 2);
    context.fill();
  }
  context.font = `700 13px ${font}`;
  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  context.fillStyle = "#fff";
  let text = label;
  while (text.length > 1 && context.measureText(text).width > space - 6) text = `${text.replace(/…$/, "").slice(0, -1)}…`;
  context.fillText(text, center, ROAD_HEIGHT - 5);
}

function Controls({ clock, playback, perCar }: { clock: Clock; playback: Playback; perCar: number }) {
  const time = usePlaybackTime(playback);
  const playing = useIsPlaying(playback);
  const length = clock.end - clock.start;
  const speed = length / PLAY_SECONDS;
  return (
    <div className="gutter mt-4 flex flex-wrap items-center gap-x-4 gap-y-1">
      <button
        type="button"
        onClick={() => (playing ? playback.pause() : playback.play())}
        aria-label={playing ? "Pause" : "Play"}
        className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-full bg-sign text-[#17181a] hover:bg-white"
      >
        <svg viewBox="0 0 20 20" className="size-5" fill="currentColor" aria-hidden="true">
          {playing ? <path d="M5 3h4v14H5zM11 3h4v14h-4z" /> : <path d="M6 3l11 7-11 7z" />}
        </svg>
      </button>
      <input
        type="range"
        aria-label="Moment in the migration"
        aria-valuetext={`${formatClock(time)} of ${formatClock(clock.end)}`}
        min={clock.start}
        max={clock.end}
        step={length / 500}
        value={time}
        onChange={(event) => playback.seek(Number(event.target.value))}
        className="min-w-40 flex-1"
        style={{ "--track": "rgb(255 255 255 / 0.3)", "--thumb": "#fff" } as React.CSSProperties}
      />
      <p className="tabular-nums">
        {formatClock(time)} of {formatClock(clock.end)}
      </p>
      <p className="w-full text-[15px] text-white/75 sm:w-auto">
        {speed >= 1.5 ? `${Math.round(speed)}× speed. ` : ""}
        {perCar >= 1.5 ? `Each car is about ${formatCount(perCar)} requests.` : "Each car is one request."}
      </p>
    </div>
  );
}
