import type { Version } from "@/engine";
import { formatDuration } from "@/engine/format";

/** What the migration is doing at a moment, for the caption above each road. */
export function phaseAt({ analysis, results }: Version, time: number): string {
  const { runs, end } = results.typical.schedule;
  if (time < 0) return "Normal traffic, migration not started";
  const failed = runs.findIndex((run) => run.status === "failed");
  if (time >= end) return failed === -1 ? "Migration done" : `Stopped at line ${analysis.statements[failed].line}`;

  for (let i = runs.length - 1; i >= 0; i--) {
    const { title, line } = analysis.statements[i];
    const { attempts, startedAt, finishedAt } = runs[i];
    if (startedAt !== undefined && time >= startedAt && time < finishedAt!) return `Line ${line}: ${title}`;
    const attempt = attempts.findLast((item) => time >= item.from);
    if (attempt && time < attempt.to) return `Line ${line}: waiting for its lock, and holding up the queue`;
  }
  const next = runs.flatMap((run) => run.attempts.map((attempt) => attempt.from)).filter((from) => from > time);
  return next.length ? `Gave up on the lock, trying again in ${formatDuration(Math.min(...next) - time)}` : "Finishing";
}
