import { hasSqlDetails, loadModule, parseSync } from "libpg-query";
import type { ParsedStatement } from "./types";

export type ParseOutcome =
  | { ok: true; statements: ParsedStatement[] }
  | { ok: false; message: string; line: number; position: number };

/** Loads the Postgres parser. Pass the .wasm bytes in a browser; Node finds them itself. */
export async function loadParser(wasm?: ArrayBuffer): Promise<void> {
  await loadModule(wasm ? { wasm } : undefined);
}

export function parseSql(sql: string): ParseOutcome {
  if (skipBlank(sql, 0) >= sql.length) return { ok: true, statements: [] };
  const toChar = byteToCharOffsets(sql);
  const lineAt = lineCounter(sql);
  try {
    const statements = (parseSync(sql).stmts ?? []).flatMap((raw) => {
      if (!raw.stmt) return [];
      const from = toChar(raw.stmt_location ?? 0);
      const end = raw.stmt_len ? toChar((raw.stmt_location ?? 0) + raw.stmt_len) : sql.length;
      const start = skipBlank(sql, from);
      const text = sql.slice(start, end).trimEnd();
      return [{ node: raw.stmt, sql: text, start, end: start + text.length, line: lineAt(start) }];
    });
    return { ok: true, statements };
  } catch (error) {
    if (!hasSqlDetails(error)) throw error;
    const position = Math.min(Math.max(error.sqlDetails?.cursorPosition ?? 0, 0), sql.length);
    return { ok: false, message: error.message, line: lineAt(position), position };
  }
}

/** Finds line numbers by binary search, so long files stay quick. */
function lineCounter(text: string): (position: number) => number {
  const breaks: number[] = [];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) breaks.push(i);
  return (position) => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (breaks[middle] < position) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  };
}

/** Skips whitespace, semicolons and comments. Postgres block comments can nest. */
function skipBlank(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    if (/[\s;]/.test(text[i])) {
      i++;
    } else if (text.startsWith("--", i)) {
      const newline = text.indexOf("\n", i);
      i = newline === -1 ? text.length : newline + 1;
    } else if (text.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      } while (depth > 0 && i < text.length);
    } else {
      break;
    }
  }
  return Math.min(i, text.length);
}

/** The parser reports UTF-8 byte offsets; editors count UTF-16 units. */
function byteToCharOffsets(text: string): (byte: number) => number {
  if (/^[\x00-\x7f]*$/.test(text)) return (byte) => byte;
  const map: number[] = [];
  let char = 0;
  for (const symbol of text) {
    const code = symbol.codePointAt(0)!;
    const bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    for (let i = 0; i < bytes; i++) map.push(char);
    char += symbol.length;
  }
  return (byte) => map[byte] ?? text.length;
}
