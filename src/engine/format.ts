/** "about" is left to the caller: 0.02 -> "a moment", 83 -> "1 min 25 s". */
export function formatDuration(seconds: number): string {
  if (seconds < 0.1) return "a moment";
  if (seconds < 1) return "under a second";
  if (seconds < 10) return `${Math.round(seconds)} s`;
  if (seconds < 57.5) return `${roundTo(seconds, seconds < 30 ? 1 : 5)} s`;
  if (seconds < 600) {
    const rounded = roundTo(seconds, 5);
    const rest = rounded % 60;
    return rest ? `${Math.floor(rounded / 60)} min ${rest} s` : `${rounded / 60} min`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.round(hours / 24)} days`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** A clock for the player: 83.4 -> "1:23". */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const pad = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(whole / 60);
  return minutes < 60
    ? `${minutes}:${pad(whole % 60)}`
    : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(whole % 60)}`;
}

/** Two significant digits, since these are estimates: 24917 -> "25,000". */
export function formatCount(count: number): string {
  const whole = Math.round(count);
  const step = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, whole))) - 1);
  return (Math.round(whole / step) * step).toLocaleString("en-US");
}

export function formatCompact(value: number): string {
  return value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
}

export function joinNames(names: string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}
