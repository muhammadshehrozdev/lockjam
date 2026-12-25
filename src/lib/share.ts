import { DEFAULT_SETTINGS, type Settings } from "@/engine";
import type { TableProfile } from "@/engine/types";

/**
 * Share links keep everything after the "#", which browsers never send to a
 * server. The text is compressed, then written in URL-safe base64.
 */
const PREFIX = "#v1=";
/** Far more than any real migration, and small enough to keep the page responsive. */
const MAX_SQL_LENGTH = 100_000;
const MAX_JSON_BYTES = 1_000_000;

export interface SharedState {
  sql: string;
  settings: Settings;
}

export async function encodeState(state: SharedState): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(state));
  const packed = await collect(new Blob([json]).stream().pipeThrough(new CompressionStream("deflate-raw")));
  let binary = "";
  for (const byte of packed) binary += String.fromCharCode(byte);
  return PREFIX + btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Returns null for anything that is not a link we made. */
export async function decodeState(hash: string): Promise<SharedState | null> {
  if (!hash.startsWith(PREFIX)) return null;
  try {
    const binary = atob(hash.slice(PREFIX.length).replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const json = await collect(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")), MAX_JSON_BYTES);
    return validate(JSON.parse(new TextDecoder().decode(json)));
  } catch {
    return null;
  }
}

async function collect(stream: ReadableStream<Uint8Array>, limit = Infinity): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Shared state is too large");
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function clamp(value: unknown, low: number, high: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback;
}

/** Links can be edited by hand, so nothing in them is trusted. */
function validate(value: unknown): SharedState | null {
  if (!isRecord(value) || typeof value.sql !== "string" || value.sql.length > MAX_SQL_LENGTH) return null;
  const given = isRecord(value.settings) ? value.settings : {};
  const profiles: [string, TableProfile][] = Object.entries(isRecord(given.profiles) ? given.profiles : {})
    .slice(0, 100)
    .flatMap(([table, profile]) =>
      isRecord(profile)
        ? [[table, {
            rows: clamp(profile.rows, 0, 1e10, 0),
            readsPerSecond: clamp(profile.readsPerSecond, 0, 1e5, 0),
            writesPerSecond: clamp(profile.writesPerSecond, 0, 1e5, 0),
          }] as [string, TableProfile]]
        : [],
    );
  return {
    sql: value.sql,
    settings: {
      wrapInTransaction: given.wrapInTransaction === true,
      profiles: Object.fromEntries(profiles),
      rowBytes: clamp(given.rowBytes, 1, 1e5, DEFAULT_SETTINGS.rowBytes),
      indexesPerTable: clamp(given.indexesPerTable, 0, 50, DEFAULT_SETTINGS.indexesPerTable),
      slowestQuerySeconds: clamp(given.slowestQuerySeconds, 0, 3600, DEFAULT_SETTINGS.slowestQuerySeconds),
      connections: clamp(given.connections, 1, 1e5, DEFAULT_SETTINGS.connections),
    },
  };
}
