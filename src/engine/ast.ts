import type { Constraint, Node, RangeVar } from "@pgsql/types";

export function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
}

/** `public.orders` and `orders` are the same table for our purposes. */
export function qualifiedName(parts: string[]): string {
  const visible = parts.length > 1 && parts[0] === "public" ? parts.slice(1) : parts;
  return visible.map(quoteIdent).join(".");
}

export function tableName(relation: RangeVar | undefined): string {
  return qualifiedName([relation?.schemaname, relation?.relname].filter((part) => part != null));
}

export function strings(nodes: Node[] | undefined): string[] {
  return (nodes ?? []).flatMap((node) => ("String" in node ? [node.String.sval ?? ""] : []));
}

export function listItems(node: Node): Node[] {
  return "List" in node ? (node.List.items ?? []) : [node];
}

/** Visits every object in a syntax tree. */
export function walk(value: unknown, visit: (type: string, node: Record<string, unknown>) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (child && typeof child === "object" && !Array.isArray(child)) {
        visit(key, child as Record<string, unknown>);
      }
      walk(child, visit);
    }
  }
}

const VOLATILE = new Set([
  "clock_timestamp",
  "gen_random_bytes",
  "gen_random_uuid",
  "nextval",
  "random",
  "timeofday",
  "uuid_generate_v1",
  "uuid_generate_v1mc",
  "uuid_generate_v4",
  "uuidv4",
  "uuidv7",
]);

const NOT_VOLATILE = new Set([
  "abs", "array_fill", "concat", "current_database", "current_setting", "date_trunc", "json_build_array",
  "json_build_object", "jsonb_build_array", "jsonb_build_object", "length", "lower", "make_date",
  "make_interval", "make_timestamp", "make_timestamptz", "md5", "now", "round", "statement_timestamp",
  "timezone", "to_char", "to_date", "to_json", "to_jsonb", "to_timestamp", "transaction_timestamp", "upper",
]);

/** Safe to call in a SELECT: these lock no table and finish at once, or only read what is already being read. */
const HARMLESS_IN_SELECT = new Set([...VOLATILE, ...NOT_VOLATILE, "avg", "count", "max", "min", "set_config", "setval", "sum", "version"]);

/** The first function in a query that could do anything, such as `SELECT backfill_orders()`. */
export function unknownFunction(node: Node): string | undefined {
  let found: string | undefined;
  walk([node], (type, value) => {
    if (type !== "FuncCall" || found) return;
    const parts = strings(value.funcname as Node[]);
    if (!HARMLESS_IN_SELECT.has(parts.at(-1) ?? "")) found = qualifiedName(parts);
  });
  return found;
}

/** `WITH moved AS (DELETE FROM orders RETURNING *) ...` changes rows wherever it appears. */
export function changesDataInWith(node: Node): boolean {
  let found = false;
  walk([node], (type, value) => {
    if (type !== "CommonTableExpr" || !value.ctequery) return;
    found ||= ["InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"].some((kind) => kind in (value.ctequery as object));
  });
  return found;
}

export type DefaultKind =
  | { kind: "none" }
  /** One value for every row, so Postgres stores it once. */
  | { kind: "constant" }
  /** A new value per row, so every row has to be written. */
  | { kind: "volatile"; fn: string }
  /** A function we do not know. Treated as volatile, and said so. */
  | { kind: "unknown"; fn: string };

export function classifyDefault(expression: Node | undefined): DefaultKind {
  if (!expression || isNullConstant(expression)) return { kind: "none" };
  let result: DefaultKind = { kind: "constant" };
  walk([expression], (type, node) => {
    if (type !== "FuncCall" || result.kind === "volatile") return;
    const fn = strings(node.funcname as Node[]).at(-1) ?? "";
    if (VOLATILE.has(fn)) result = { kind: "volatile", fn };
    else if (!NOT_VOLATILE.has(fn)) result = { kind: "unknown", fn };
  });
  return result;
}

function isNullConstant(node: Node): boolean {
  if ("TypeCast" in node) return node.TypeCast.arg ? isNullConstant(node.TypeCast.arg) : false;
  return "A_Const" in node && Boolean(node.A_Const.isnull);
}

function columnName(node: Node | undefined): string | undefined {
  return node && "ColumnRef" in node ? strings(node.ColumnRef.fields).at(-1) : undefined;
}

/** Columns that a CHECK expression proves are never null. */
export function columnsProvenNotNull(expression: Node | undefined): string[] {
  if (!expression) return [];
  if ("NullTest" in expression && expression.NullTest.nulltesttype === "IS_NOT_NULL") {
    const column = columnName(expression.NullTest.arg);
    return column ? [column] : [];
  }
  if ("BoolExpr" in expression && expression.BoolExpr.boolop === "AND_EXPR") {
    return (expression.BoolExpr.args ?? []).flatMap(columnsProvenNotNull);
  }
  return [];
}

function integer(node: Node | undefined): number | undefined {
  if (!node || !("A_Const" in node)) return undefined;
  const { ival, fval } = node.A_Const;
  if (ival) return ival.ival ?? 0;
  return fval?.fval !== undefined && /^\d+$/.test(fval.fval) ? Number(fval.fval) : undefined;
}

/**
 * The most rows a WHERE clause can match, when it limits one integer column to a
 * literal range, as batched backfills do. Undefined when we cannot tell.
 */
export function rowLimit(where: Node | undefined): number | undefined {
  const low = new Map<string, number>();
  const high = new Map<string, number>();
  const visit = (node: Node): void => {
    if ("BoolExpr" in node && node.BoolExpr.boolop === "AND_EXPR") {
      node.BoolExpr.args?.forEach(visit);
      return;
    }
    if (!("A_Expr" in node)) return;
    const { kind, name, lexpr, rexpr } = node.A_Expr;
    const column = columnName(lexpr);
    if (!column) return;
    if (kind === "AEXPR_BETWEEN" && rexpr) {
      const [from, to] = listItems(rexpr).map(integer);
      if (from !== undefined && to !== undefined) {
        low.set(column, from);
        high.set(column, to + 1);
      }
      return;
    }
    const value = integer(rexpr);
    if (kind !== "AEXPR_OP" || value === undefined) return;
    const operator = strings(name)[0];
    if (operator === ">=") low.set(column, value);
    else if (operator === ">") low.set(column, value + 1);
    else if (operator === "<") high.set(column, value);
    else if (operator === "<=") high.set(column, value + 1);
    else if (operator === "=") {
      low.set(column, value);
      high.set(column, value + 1);
    }
  };
  if (where) visit(where);
  const sizes = [...low].flatMap(([column, from]) => {
    const to = high.get(column);
    return to === undefined ? [] : [Math.max(0, to - from)];
  });
  return sizes.length ? Math.min(...sizes) : undefined;
}

const UNIT_SECONDS: Record<string, number> = { us: 1e-6, ms: 1e-3, s: 1, min: 60, h: 3600, d: 86400 };

/** Reads a Postgres time setting. Bare numbers are milliseconds; zero means "no limit". */
export function settingSeconds(value: Node | undefined): number | null | undefined {
  if (!value || !("A_Const" in value)) return undefined;
  const text = value.A_Const.sval?.sval ?? String(integer(value) ?? "");
  const match = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * UNIT_SECONDS[match[2] ?? "ms"] || null;
}

export function constraintsOf(nodes: Node[] | undefined): Constraint[] {
  return (nodes ?? []).flatMap((node) => ("Constraint" in node ? [node.Constraint] : []));
}
