import { useEffect, useState } from "react";
import { loadParser, parseSql, type ParseOutcome } from "@/engine/parse";
import type { ParsedStatement } from "@/engine/types";

const TYPING_PAUSE_MS = 250;

let parser: Promise<void> | undefined;

function ensureParser(): Promise<void> {
  parser ??= fetch("/libpg-query.wasm")
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    })
    .then(loadParser)
    .catch((error) => {
      parser = undefined; // the next edit tries again
      throw error;
    });
  return parser;
}

export type ParsedSql =
  | { status: "ready"; statements: ParsedStatement[] }
  | { status: "loading" }
  | { status: "invalid"; line: number; message: string }
  | { status: "offline" };

/** Parses as you type. Examples come parsed already, so they never wait. */
export function useParsedSql(sql: string, preparsed: Record<string, ParsedStatement[]>): ParsedSql {
  const [result, setResult] = useState<{ sql: string; outcome: ParseOutcome | "offline" }>();
  const known = preparsed[sql];

  useEffect(() => {
    if (known) {
      ensureParser().catch(() => {}); // warm up for the first edit
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      ensureParser().then(
        () => current && setResult({ sql, outcome: parseSql(sql) }),
        () => current && setResult({ sql, outcome: "offline" }),
      );
    }, TYPING_PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [sql, known]);

  if (known) return { status: "ready", statements: known };
  if (result?.sql !== sql) return { status: "loading" };
  if (result.outcome === "offline") return { status: "offline" };
  if (result.outcome.ok) return { status: "ready", statements: result.outcome.statements };
  return { status: "invalid", line: result.outcome.line, message: result.outcome.message };
}
