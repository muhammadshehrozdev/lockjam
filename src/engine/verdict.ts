import { formatCount, formatDuration, joinNames } from "./format";
import type { Region, Simulation, Stream } from "./simulate";
import type { Analysis, Pace } from "./types";

export interface Verdict {
  tone: "clear" | "brief" | "jam" | "refused";
  headline: string;
  detail: string;
}

/** Shorter than this and a page load hides it. */
const UNNOTICED_SECONDS = 0.25;
const BRIEF_SECONDS = 3;

const lasting = ({ from, until }: Region) => until - from;

/** Sums up a simulation in one sentence a person would say out loud. */
export function judge(analysis: Analysis, results: Record<Pace, Simulation>): Verdict {
  const result = results.typical;
  const gaps = analysis.statements.filter((statement) => statement.topic === "not-modelled");
  const caveat = gaps.length
    ? ` ${gaps.length === 1 ? `Line ${gaps[0].line} is` : `Lines ${joinNames(gaps.map((gap) => String(gap.line)))} are`} not simulated, so the real effect may be worse.`
    : "";

  const refusedAt = result.schedule.runs.findIndex((run) => run.status === "failed");
  if (refusedAt !== -1) {
    const { line } = analysis.statements[refusedAt];
    const rest = refusedAt < analysis.statements.length - 1 ? " Nothing after it runs." : "";
    return {
      tone: "refused",
      headline: `Postgres stops at line ${line}`,
      detail: `It says: ${result.schedule.runs[refusedAt].error}.${rest}${caveat}`,
    };
  }

  const blocked = result.streams.filter((stream) => stream.perSecond > 0 && ownRegions(stream).length > 0);
  const longest = Math.max(0, ...blocked.flatMap((stream) => ownRegions(stream).map(lasting)));
  if (longest < UNNOTICED_SECONDS) {
    if (gaps.length > 0) {
      return { tone: "brief", headline: "Nothing blocks traffic in the part we can simulate", detail: caveat.trim() };
    }
    const seconds = result.schedule.end;
    return {
      tone: "clear",
      headline: "Nobody notices this migration",
      detail: seconds >= 1 ? `It runs for about ${formatDuration(seconds)} while reads and writes carry on.` : "Reads and writes carry on.",
    };
  }

  const affected = blocked.filter((stream) => Math.max(...ownRegions(stream).map(lasting)) >= longest / 2);
  const tables = [...new Set(affected.map((stream) => stream.table))];
  const names = tables.length > 3 ? `${tables.length} tables` : joinNames(tables);
  const both = affected.some((stream) => stream.traffic === "read") && affected.some((stream) => stream.traffic === "write");
  const pauses = Math.max(...affected.map((stream) => ownRegions(stream).filter((region) => lasting(region) >= UNNOTICED_SECONDS).length));
  const what = both ? "Traffic to" : affected[0].traffic === "write" ? "Writes to" : "Reads from";
  const time = formatDuration(longest);

  let headline: string;
  if (pauses > 1) headline = `${what} ${names} pause${both ? "s" : ""} ${pauses} times, up to ${time} each`;
  else if (longest < BRIEF_SECONDS) headline = `${what} ${names} pause${both ? "s" : ""} for ${time}`;
  else if (isGradual(result, affected[0])) headline = `${what} ${names} pile up for about ${time}`;
  else headline = both ? `Nothing can use ${names} for about ${time}` : `${what} ${names} stop for about ${time}`;

  const failures = result.failed >= 1 ? `, and ${formatCount(result.failed)} of them ${timeOut(result.failed)}` : "";
  const spread = poolText(result);
  return {
    tone: longest < BRIEF_SECONDS ? "brief" : "jam",
    headline,
    detail: `${requestsWait(result.delayed)}${failures}.${spread}${rangeText(results, longest)}${caveat}`,
  };
}

function poolText({ poolExhausted }: Simulation): string {
  if (poolExhausted.length === 0) return "";
  const longest = Math.max(...poolExhausted.map(({ from, until }) => until - from));
  if (longest < BRIEF_SECONDS) return ` Every database connection is taken for ${formatDuration(longest)}.`;
  const { from } = poolExhausted[0];
  const start = from >= 1 ? `After ${formatDuration(from)}` : "Almost at once";
  return ` ${start} every database connection is taken, so the rest of the app stops too.`;
}

/** The payoff of the safer version: "510 requests wait instead of 14,000, and none time out." */
export function compare(yours: Simulation, safer: Simulation): string {
  if (yours.delayed < 1) return "";
  const [before, after] = [formatCount(yours.delayed), formatCount(safer.delayed)];
  const failures =
    yours.failed < 1
      ? ""
      : `, and ${safer.failed < 1 ? "none" : formatCount(safer.failed)} ${timeOut(safer.failed)} instead of ${formatCount(yours.failed)}`;
  if (before === after && !failures) return `${requestsWait(safer.delayed)}, the same as before.`;
  return `${requestsWait(safer.delayed)} instead of ${before}${failures}.`;
}

function requestsWait(count: number): string {
  if (count < 1) return "No requests wait";
  return Math.round(count) === 1 ? "1 request waits" : `About ${formatCount(count)} requests wait`;
}

const timeOut = (count: number) => (Math.round(count) === 1 ? "times out" : "time out");

/** Regions caused by a lock on the stream's own table, not by the full pool. */
function ownRegions(stream: Stream): Region[] {
  return stream.regions.filter((region) => !region.onlyPool);
}

/** True when writes are caught row by row, as in a bulk update, rather than all at once. */
function isGradual(result: Simulation, stream: Stream): boolean {
  const windows = result.schedule.windows.filter((item) => item.table === stream.table && item.traffic === stream.traffic);
  const seconds = (gradual: boolean) =>
    windows.filter((item) => item.fullAt > item.from === gradual).reduce((sum, item) => sum + item.until - item.from, 0);
  return seconds(true) > seconds(false);
}

function rangeText(results: Record<Pace, Simulation>, typical: number): string {
  const longest = (pace: Pace) => Math.max(0, ...results[pace].streams.flatMap((stream) => ownRegions(stream).map(lasting)));
  const [low, high] = [formatDuration(longest("fast")), formatDuration(longest("slow"))];
  if (typical < BRIEF_SECONDS || low === high) return "";
  return ` Depending on your hardware, the block lasts ${low} to ${high}.`;
}
