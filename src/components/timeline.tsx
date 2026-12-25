"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Report, Version } from "@/engine";
import { formatClock, formatCompact, formatCount, formatDuration } from "@/engine/format";
import { LEAD_SECONDS } from "@/engine/simulate";
import type { AnalyzedStatement } from "@/engine/types";
import { useWidth, type Playback } from "@/lib/playback";

const PLOT_HEIGHT = 190;
/** Text on the left, time on the right. Shared by the chart and every row under it. */
const COLUMNS = "grid gap-x-8 gap-y-3 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]";

interface Scale {
  start: number;
  end: number;
  percent: (time: number) => number;
}

export function Timeline({ report, playback }: { report: Report; playback: Playback }) {
  const [choice, setChoice] = useState<"yours" | "safer">("yours");
  const version = choice === "safer" && report.safer ? report.safer : report.yours;
  const { analysis, results } = version;
  const simulation = results.typical;
  const scale = useMemo<Scale>(() => {
    const [start, end] = [-LEAD_SECONDS, simulation.end];
    return { start, end, percent: (time) => ((Math.min(end, Math.max(start, time)) - start) / (end - start)) * 100 };
  }, [simulation]);

  const section = usePlayheadVariable(scale, playback);

  return (
    <section ref={section} className="gutter py-10" aria-labelledby="timeline-title">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h2 id="timeline-title" className="text-3xl font-black tracking-tight">
          Second by second
        </h2>
        {report.safer && (
          <div className="flex rounded-md border border-ink" role="group" aria-label="Version">
            {(["yours", "safer"] as const).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={(version === report.safer ? "safer" : "yours") === key}
                onClick={() => setChoice(key)}
                className="min-h-11 cursor-pointer px-4 font-bold first:rounded-l-[5px] last:rounded-r-[5px] aria-pressed:bg-ink aria-pressed:text-ground"
              >
                {key === "yours" ? "Your migration" : "Safer version"}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={COLUMNS}>
        <div>
          <h3 className="text-lg font-extrabold">Requests waiting</h3>
          <p className="mt-1 text-muted">Everyone who has sent a request and not got an answer yet.</p>
          <div className="mt-3 flex gap-5" role="list">
            <Key swatch="bg-read">Reads</Key>
            <Key swatch="bg-write">Writes</Key>
          </div>
          {simulation.poolExhausted.length > 0 && (
            <p className="mt-3 max-w-[60ch] font-semibold">
              From {formatClock(simulation.poolExhausted[0].from)} every database connection is taken, so requests wait even when no lock is in their way.
            </p>
          )}
        </div>
        <WaitingChart version={version} scale={scale} playback={playback} />
      </div>

      <div className="mt-8 flex flex-wrap gap-x-6 gap-y-2" role="list" aria-label="Key for the bars">
        <Key swatch="hatched">Waiting for its lock</Key>
        <Key swatch="bg-stop">Running, traffic blocked</Key>
        <Key swatch="bg-stop opacity-45">Finished, lock kept until commit</Key>
        <Key swatch="bg-muted">Running, nobody blocked</Key>
      </div>
      <ol className="mt-3">
        {analysis.statements.map((statement, index) => (
          <StatementRow key={`${index}-${statement.start}`} statement={statement} index={index} version={version} scale={scale} />
        ))}
      </ol>
      <WaitingTable version={version} />
    </section>
  );
}

function Key({ swatch, children }: { swatch: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-2" role="listitem">
      <span className={`h-3.5 w-5 rounded-[3px] ${swatch}`} aria-hidden="true" />
      {children}
    </span>
  );
}

/** Its position is a CSS variable, so hundreds of rows can follow the animation cheaply. */
function Playhead() {
  return <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-px bg-ink" style={{ left: "var(--playhead)" }} />;
}

function usePlayheadVariable(scale: Scale, playback: Playback) {
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    const update = () => section.current?.style.setProperty("--playhead", `${scale.percent(playback.getTime())}%`);
    update();
    return playback.subscribe(update);
  }, [scale, playback]);
  return section;
}

/** Round steps for an axis: 1, 2 or 5 times a power of ten. */
function niceStep(range: number, count: number): number {
  const rough = range / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  return power * ([1, 2, 5, 10].find((step) => step * power >= rough) ?? 10);
}

function WaitingChart({ version, scale, playback }: { version: Version; scale: Scale; playback: Playback }) {
  const [width, measure] = useWidth(800);
  const [hover, setHover] = useState<number>();
  const simulation = version.results.typical;
  const samples = useMemo(() => {
    const edges = simulation.streams.flatMap((stream) => stream.regions.flatMap(({ from, until }) => [from, until - 1e-6, until]));
    const even = Array.from({ length: 201 }, (_, i) => scale.start + (i / 200) * (scale.end - scale.start));
    return [...new Set([...even, ...edges])].sort((a, b) => a - b).map((time) => ({ time, ...simulation.waitingAt(time) }));
  }, [simulation, scale]);

  const peak = Math.max(...samples.map((sample) => sample.read + sample.write));
  const step = peak >= 1 ? niceStep(peak, 3) : 1;
  const top = peak >= 1 ? Math.ceil(peak / step) * step : 1;
  const x = (time: number) => (scale.percent(time) / 100) * width;
  const y = (value: number) => PLOT_HEIGHT - (value / top) * (PLOT_HEIGHT - 12);
  const line = (value: (sample: (typeof samples)[number]) => number) =>
    samples.map((sample, i) => `${i ? "L" : "M"}${x(sample.time).toFixed(1)},${y(value(sample)).toFixed(1)}`).join("");
  const readLine = line((sample) => sample.read);
  const totalLine = line((sample) => sample.read + sample.write);
  const back = [...samples].reverse().map((sample) => `L${x(sample.time).toFixed(1)},${y(sample.read).toFixed(1)}`).join("");

  const timeStep = niceStep(scale.end - scale.start, Math.max(3, Math.floor(width / 110)));
  const timeTicks = Array.from({ length: Math.floor(scale.end / timeStep) + 1 }, (_, i) => i * timeStep);
  const shown = hover === undefined ? undefined : { time: hover, ...simulation.waitingAt(hover) };

  return (
    <div ref={measure} className="relative min-w-0 pb-7">
      <svg
        width={width}
        height={PLOT_HEIGHT}
        className="block touch-pan-y overflow-visible"
        role="img"
        aria-label={peak >= 1 ? `Up to ${formatCount(peak)} requests wait at the same time` : "No requests wait"}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setHover(scale.start + ((event.clientX - box.left) / box.width) * (scale.end - scale.start));
        }}
        onPointerLeave={() => setHover(undefined)}
        onClick={() => hover !== undefined && playback.seek(hover)}
      >
        <rect width={width} height={PLOT_HEIGHT} fill="transparent" />
        {Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step).map((value) => (
          <line key={value} x1={0} x2={width} y1={y(value)} y2={y(value)} stroke="var(--line)" />
        ))}
        <path d={`${readLine}L${width},${PLOT_HEIGHT}L0,${PLOT_HEIGHT}Z`} fill="var(--read)" fillOpacity={0.22} />
        <path d={`${totalLine}${back}Z`} fill="var(--write)" fillOpacity={0.22} />
        <path d={readLine} fill="none" stroke="var(--read)" strokeWidth={2} strokeLinejoin="round" />
        <path d={totalLine} fill="none" stroke="var(--write)" strokeWidth={2} strokeLinejoin="round" />
        {peak >= 1 &&
          Array.from({ length: Math.round(top / step) }, (_, i) => (i + 1) * step).map((value) => (
            <text key={value} x={0} y={y(value) + 15} fill="var(--muted)" fontSize={14} className="tabular-nums">
              {formatCompact(value)}
            </text>
          ))}
        {shown && <line x1={x(shown.time)} x2={x(shown.time)} y1={0} y2={PLOT_HEIGHT} stroke="var(--muted)" />}
      </svg>
      <div className="absolute inset-x-0 top-0" style={{ height: PLOT_HEIGHT }}>
        <div className="pointer-events-none relative h-full">
          <Playhead />
          {peak < 1 && <p className="absolute inset-0 grid place-items-center text-lg font-bold">Nobody waits</p>}
        </div>
      </div>
      {shown && (
        <div
          className="pointer-events-none absolute top-2 z-10 rounded-md bg-ink px-3 py-2 text-[15px] leading-snug text-ground"
          style={x(shown.time) > width / 2 ? { right: width - x(shown.time) + 10 } : { left: x(shown.time) + 10 }}
        >
          <p>{shown.time < 0 ? "Before the migration" : `At ${formatClock(shown.time)}`}</p>
          <p><strong>{formatCount(shown.write)}</strong> writes waiting</p>
          <p><strong>{formatCount(shown.read)}</strong> reads waiting</p>
        </div>
      )}
      {timeTicks.map((time) => (
        <span
          key={time}
          className="absolute bottom-0 text-[14px] tabular-nums text-muted"
          style={{ left: `${scale.percent(time)}%`, transform: time === 0 ? undefined : "translateX(-50%)", display: scale.percent(time) > 97 ? "none" : undefined }}
        >
          {formatClock(time)}
        </span>
      ))}
    </div>
  );
}

interface RowProps {
  statement: AnalyzedStatement;
  index: number;
  version: Version;
  scale: Scale;
}

function StatementRow({ statement, index, version, scale }: RowProps) {
  const { schedule } = version.results.typical;
  const run = schedule.runs[index];
  const blocksWhile = (from: number, until: number) =>
    schedule.windows.some((window) => window.statement === index && window.cause === "holding" && window.from < until && window.until > from);

  const bars: { from: number; to: number; look: string; name: string }[] = run.attempts
    .filter((attempt) => attempt.to > attempt.from)
    .map((attempt) => ({ ...attempt, look: "hatched", name: "waiting for its lock" }));
  if (run.startedAt !== undefined && run.finishedAt !== undefined) {
    const stops = blocksWhile(run.startedAt, run.finishedAt);
    bars.push({ from: run.startedAt, to: run.finishedAt, look: stops ? "bg-stop" : "bg-muted", name: stops ? "running, traffic blocked" : "running, nobody blocked" });
    if (run.releasedAt! - run.finishedAt > 0.001 && blocksWhile(run.finishedAt, run.releasedAt!)) {
      bars.push({ from: run.finishedAt, to: run.releasedAt!, look: "bg-stop opacity-45", name: "finished, lock kept until commit" });
    }
  }
  const time = run.finishedAt === undefined ? undefined : run.finishedAt - run.attempts[0].from;
  const status =
    run.status === "not-run" ? "Never runs" : run.error ? `Fails: ${run.error}` : statement.topic === "not-modelled" ? "Not simulated" : time! < 0.1 ? "A moment" : time! < 1 ? "Under a second" : `About ${formatDuration(time!)}`;

  return (
    <li className={`${COLUMNS} border-t border-line py-4`}>
      <div className="min-w-0">
        <h3 className="text-lg font-extrabold leading-snug">
          {statement.title} <span className="font-medium text-muted">line {statement.line}</span>
        </h3>
        <p className={run.error || run.status === "not-run" ? "font-bold text-stop" : "text-muted"}>{status}</p>
      </div>
      <div className="min-w-0">
        <div className="relative h-6 rounded-[4px] bg-panel" role="img" aria-label={bars.map((bar) => `${formatClock(bar.from)} to ${formatClock(bar.to)}: ${bar.name}`).join("; ") || status}>
          {bars.map((bar) => (
            <span
              key={`${bar.from}-${bar.name}`}
              title={`${formatDuration(bar.to - bar.from)} ${bar.name}`}
              className={`absolute inset-y-0 min-w-[3px] rounded-[3px] ${bar.look}`}
              style={{ left: `${scale.percent(bar.from)}%`, width: `${scale.percent(bar.to) - scale.percent(bar.from)}%` }}
            />
          ))}
          <Playhead />
        </div>
        <pre className="mt-3 overflow-x-auto font-mono text-[15px] leading-normal">{statement.sql}</pre>
        <p className="mt-2 max-w-[75ch]">{statement.why}</p>
        {statement.notes.map((note) => (
          <p key={note} className="mt-1 max-w-[75ch] text-muted">
            {note}
          </p>
        ))}
        {statement.locks.length > 0 && (
          <p className="mt-1 text-[15px] text-muted">
            {statement.locks.map((lock) => `${lock.mode} lock on ${lock.table}`).join(", ")}
          </p>
        )}
      </div>
    </li>
  );
}

function WaitingTable({ version }: { version: Version }) {
  const streams = version.results.typical.streams.filter((stream) => stream.perSecond > 0);
  if (streams.length === 0) return null;
  return (
    <div className="mt-6 overflow-x-auto">
      <table className="w-full min-w-[34rem] border-collapse text-left tabular-nums">
        <caption className="mb-2 text-left text-lg font-extrabold">Who waits, in total</caption>
        <thead>
          <tr className="border-b-2 border-ink">
            {["Table", "Traffic", "Blocked for", "Had to wait", "Timed out"].map((title, i) => (
              <th key={title} scope="col" className={`py-2 pr-4 ${i > 1 ? "text-right" : ""}`}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {streams.map((stream) => (
            <tr key={`${stream.table} ${stream.traffic}`} className="border-b border-line">
              <td className="py-2 pr-4 font-mono">{stream.table}</td>
              <td className="py-2 pr-4">{stream.traffic === "read" ? "Reads" : "Writes"}</td>
              <td className="py-2 pr-4 text-right">{stream.blockedSeconds > 0 ? formatDuration(stream.blockedSeconds) : "never"}</td>
              <td className="py-2 pr-4 text-right">{formatCount(stream.delayed)}</td>
              <td className="py-2 pr-4 text-right">{formatCount(stream.failed)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
