import type { AlterTableCmd, AlterTableStmt, ColumnDef, Constraint, Node, RangeVar } from "@pgsql/types";
import { deparseSync } from "pgsql-deparser";
import { classifyDefault, constraintsOf, quoteIdent, strings, tableName } from "./ast";
import type { Analysis, AnalyzedStatement } from "./types";

export const SUGGESTED_LOCK_TIMEOUT = "2s";
export const BATCH_ROWS = 10_000;

export interface Rewrite {
  /** The safer migration, or null when there is nothing to improve. */
  sql: string | null;
  /** What was changed, one line each. */
  changes: string[];
  /** Things the tool cannot do for you. */
  manual: string[];
  /** Whether the result can still run inside a migration tool's own transaction. */
  wrapInTransaction: boolean;
}

interface Step {
  comment?: string;
  sql: string;
  /** "short": needs a strong lock for a moment. "long": runs beside traffic. */
  lock: "short" | "long" | "none";
}

interface Plan {
  steps: Step[];
  changes?: string[];
  manual?: string[];
}

/**
 * Turns a migration into steps that each hold a strong lock only for a moment.
 * Transactions that contain slow work are taken apart; quick ones stay together.
 */
export function rewrite(analysis: Analysis): Rewrite {
  const changes: string[] = [];
  const manual: string[] = [];
  const steps: Step[] = [];
  let wrapInTransaction = false;

  for (const unit of analysis.units) {
    // The safer version sets its own timeouts, so the original ones are dropped.
    const statements = analysis.statements.slice(unit.from, unit.to + 1).filter((statement) => !statement.lockTimeout);
    const isMarker = (statement: AnalyzedStatement) => statement.topic === "transaction";
    const plans = statements.map((statement) => (isMarker(statement) ? undefined : planFor(statement)));

    const quick =
      statements.every((statement) => statement.work.length === 0 && !statement.error) &&
      plans.every((plan) => plan?.steps.every((step) => step.lock !== "long") ?? true);
    const split = unit.transaction && !quick;
    if (unit.transaction && quick && !statements.some(isMarker)) wrapInTransaction = true;
    if (split && statements.filter((statement) => statement.locks.length > 0).length > 1) {
      changes.push("Runs each statement by itself, so a lock is released as soon as its statement is done.");
    }

    statements.forEach((statement, index) => {
      const plan = plans[index];
      if (plan) {
        steps.push(...plan.steps);
        changes.push(...(plan.changes ?? []));
        manual.push(...(plan.manual ?? []));
      } else if (!split) {
        steps.push({ sql: statement.sql, lock: statements.some(needsStrongLock) ? "short" : "none" });
      }
    });
  }

  const needsTimeout = steps.some((step) => step.lock === "short");
  const hadTimeout = analysis.statements.some((statement) => statement.lockTimeout?.seconds);
  if (needsTimeout && !hadTimeout) {
    changes.push(
      `Sets lock_timeout to ${SUGGESTED_LOCK_TIMEOUT}, so a statement stuck behind a slow query gives up instead of holding up everyone else. Run it again if it does.`,
    );
  }
  return {
    sql: changes.length > 0 ? print(steps) : null,
    changes: [...new Set(changes)],
    manual: [...new Set(manual)],
    wrapInTransaction,
  };
}

const LIGHT = new Set(["ACCESS SHARE", "ROW SHARE", "ROW EXCLUSIVE", "SHARE UPDATE EXCLUSIVE"]);
const needsStrongLock = (statement: AnalyzedStatement) => statement.locks.some((lock) => !LIGHT.has(lock.mode));

function print(steps: Step[]): string {
  const lines: string[] = [];
  let timeout: "on" | "off" = "off";
  for (const step of steps) {
    if (step.lock === "short" && timeout === "off") {
      lines.push(`SET lock_timeout = '${SUGGESTED_LOCK_TIMEOUT}';`, "");
      timeout = "on";
    } else if (step.lock === "long" && timeout === "on") {
      lines.push("-- A timeout here could leave an invalid index behind", "SET lock_timeout = 0;", "");
      timeout = "off";
    }
    if (step.comment) lines.push(`-- ${step.comment}`);
    lines.push(`${step.sql};`, "");
  }
  return lines.join("\n").trimEnd() + "\n";
}

const toSql = (node: Node): string => deparseSync(node, { pretty: false }).replace(/;\s*$/, "");

function planFor(statement: AnalyzedStatement): Plan {
  const { node } = statement;
  const asIs: Plan = {
    steps: [{ sql: statement.sql, lock: needsStrongLock(statement) ? "short" : statement.allowedInTransaction ? "none" : "long" }],
  };
  // Statements on tables created in this migration have no locks left, and are fine as they are.
  if (statement.locks.length === 0) return asIs;

  if ("IndexStmt" in node && !node.IndexStmt.concurrent) {
    return {
      steps: [{ sql: toSql({ IndexStmt: { ...node.IndexStmt, concurrent: true } }), lock: "long" }],
      changes: ["Builds the index with CONCURRENTLY, so writes carry on."],
    };
  }
  if ("DropStmt" in node && node.DropStmt.removeType === "OBJECT_INDEX" && !node.DropStmt.concurrent) {
    // Postgres accepts only one index at a time with CONCURRENTLY.
    return {
      steps: (node.DropStmt.objects ?? []).map((object) => ({
        sql: toSql({ DropStmt: { ...node.DropStmt, objects: [object], concurrent: true } }),
        lock: "long",
      })),
      changes: ["Drops the index with CONCURRENTLY, so it never queues in front of traffic."],
    };
  }
  if ("ReindexStmt" in node && statement.topic === "index-build") {
    const { kind, relation } = node.ReindexStmt;
    const what = kind === "REINDEX_OBJECT_TABLE" ? "TABLE" : "INDEX";
    return {
      steps: [{ sql: `REINDEX ${what} CONCURRENTLY ${rawName(relation)}`, lock: "long" }],
      changes: ["Rebuilds with CONCURRENTLY, so reads and writes carry on."],
    };
  }
  if ("UpdateStmt" in node || "DeleteStmt" in node) return batches(statement);
  if ("VacuumStmt" in node && statement.topic === "rewrite") {
    return { ...asIs, manual: ["VACUUM FULL has no online version in Postgres. A plain VACUUM is usually enough; the pg_repack extension can shrink a table while it is in use."] };
  }
  if ("ClusterStmt" in node) {
    return { ...asIs, manual: ["CLUSTER has no online version in Postgres. The pg_repack extension can reorder a table while it is in use."] };
  }
  if ("AlterTableStmt" in node) return alterPlan(node.AlterTableStmt, statement, asIs);
  return asIs;
}

/** Keeps the name as written, including a `public.` prefix. */
function rawName(relation: RangeVar | undefined): string {
  return [relation?.schemaname, relation?.relname].filter((part) => part != null).map(quoteIdent).join(".");
}

const batchNote = (table: string) => `Repeat with the next ${BATCH_ROWS.toLocaleString("en-US")} ids until ${table} is done`;
const BATCH_MANUAL =
  "Batches assume a numeric primary key called id. Change the column if yours is different, and run the batches from a script.";

function batches(statement: AnalyzedStatement): Plan {
  const work = statement.work[0];
  const asIs: Plan = { steps: [{ sql: statement.sql, lock: "none" }] };
  if (work?.kind !== "row-write" || work.rows !== "all") return asIs;
  const { node } = statement;
  const target = "UpdateStmt" in node ? node.UpdateStmt : "DeleteStmt" in node ? node.DeleteStmt : undefined;
  if (!target || ("fromClause" in target && target.fromClause) || ("usingClause" in target && target.usingClause)) {
    return { ...asIs, manual: ["This UPDATE or DELETE joins other tables, so LockJam cannot split it into batches for you."] };
  }
  const range: Node = {
    A_Expr: {
      kind: "AEXPR_BETWEEN",
      name: [{ String: { sval: "BETWEEN" } }],
      lexpr: { ColumnRef: { fields: [{ String: { sval: "id" } }] } },
      rexpr: { List: { items: [{ A_Const: { ival: { ival: 1 } } }, { A_Const: { ival: { ival: BATCH_ROWS } } }] } },
    },
  };
  // ANDing onto an OR needs brackets, which the printer does not add by itself.
  const limited = target.whereClause
    ? `${toSql(withWhere(node, range))} AND (${whereText(node)})`
    : toSql(withWhere(node, range));
  return {
    steps: [{ comment: batchNote(tableName(target.relation)), sql: limited, lock: "none" }],
    changes: [`Splits the ${"UpdateStmt" in node ? "update" : "delete"} into batches of ${BATCH_ROWS.toLocaleString("en-US")}, so each row is locked only for a moment.`],
    manual: [BATCH_MANUAL],
  };
}

function withWhere(node: Node, whereClause: Node): Node {
  if ("UpdateStmt" in node) return { UpdateStmt: { ...node.UpdateStmt, whereClause, returningClause: undefined } };
  if ("DeleteStmt" in node) return { DeleteStmt: { ...node.DeleteStmt, whereClause, returningClause: undefined } };
  return node;
}

function whereText(node: Node): string {
  const where = "UpdateStmt" in node ? node.UpdateStmt.whereClause : "DeleteStmt" in node ? node.DeleteStmt.whereClause : undefined;
  return expressionSql(where!);
}

/** Prints an expression by wrapping it in SELECT and removing the wrapper. */
function expressionSql(expression: Node): string {
  return toSql({ SelectStmt: { targetList: [{ ResTarget: { val: expression } }], limitOption: "LIMIT_OPTION_DEFAULT", op: "SETOP_NONE" } }).replace(/^SELECT\s+/, "");
}

function alterPlan(alter: AlterTableStmt, statement: AnalyzedStatement, asIs: Plan): Plan {
  if (statement.topic === "background") return { steps: [{ sql: statement.sql, lock: "none" }] };
  const slow = statement.work.length > 0 || statement.error !== undefined;
  if (!slow) return asIs;

  const context: AlterContext = {
    alter,
    table: rawName(alter.relation),
    relation: alter.relation?.relname ?? "",
  };
  const plans = (alter.cmds ?? []).flatMap((item) => ("AlterTableCmd" in item ? [splitCommand(item.AlterTableCmd, context)] : []));
  return {
    steps: plans.flatMap((plan) => plan.steps),
    changes: plans.flatMap((plan) => plan.changes ?? []),
    manual: plans.flatMap((plan) => plan.manual ?? []),
  };
}

interface AlterContext {
  alter: AlterTableStmt;
  /** Quoted name, ready for SQL. */
  table: string;
  /** Bare name, for building constraint names. */
  relation: string;
}

/** Postgres cuts names at 63 bytes; staying under that keeps ours predictable. */
const constraintName = (...parts: string[]) => parts.join("_").slice(0, 63);

function single(context: AlterContext, cmd: AlterTableCmd): string {
  return toSql({ AlterTableStmt: { ...context.alter, cmds: [{ AlterTableCmd: cmd }] } });
}

function splitCommand(cmd: AlterTableCmd, context: AlterContext): Plan {
  const { table } = context;
  const asIs: Plan = { steps: [{ sql: single(context, cmd), lock: "short" }] };

  switch (cmd.subtype) {
    case "AT_SetNotNull":
      return {
        steps: notNullSteps(context, cmd.name ?? ""),
        changes: ["Proves there are no nulls with a CHECK first, so SET NOT NULL does not have to read the table under a strong lock."],
      };

    case "AT_AddConstraint": {
      const constraint = (cmd.def as { Constraint: Constraint }).Constraint;
      return constraintPlan(constraint, context) ?? asIs;
    }

    case "AT_AddColumn":
      return addColumnPlan(cmd, context) ?? asIs;

    case "AT_AlterColumnType":
      return changeTypePlan(cmd, context);

    case "AT_SetLogged":
    case "AT_SetUnLogged":
    case "AT_SetAccessMethod":
    case "AT_SetTableSpace":
      return { ...asIs, manual: [`Postgres has no online way to do this. Plan a maintenance window for ${table}, or copy the data into a new table and swap.`] };

    default:
      return asIs;
  }
}

function notNullSteps({ table, relation }: AlterContext, column: string): Step[] {
  const check = quoteIdent(constraintName(relation, column, "not_null_check"));
  const name = quoteIdent(column);
  return [
    { sql: `ALTER TABLE ${table} ADD CONSTRAINT ${check} CHECK (${name} IS NOT NULL) NOT VALID`, lock: "short" },
    { comment: "Reads the whole table, but lets reads and writes carry on", sql: `ALTER TABLE ${table} VALIDATE CONSTRAINT ${check}`, lock: "none" },
    { comment: "Instant, because the CHECK already proves it", sql: `ALTER TABLE ${table} ALTER COLUMN ${name} SET NOT NULL`, lock: "short" },
    { sql: `ALTER TABLE ${table} DROP CONSTRAINT ${check}`, lock: "short" },
  ];
}

function constraintPlan(constraint: Constraint, context: AlterContext): Plan | undefined {
  const { table, relation } = context;
  if (constraint.skip_validation || constraint.indexname) return undefined;

  switch (constraint.contype) {
    case "CONSTR_CHECK":
    case "CONSTR_FOREIGN": {
      const isForeign = constraint.contype === "CONSTR_FOREIGN";
      const columns = isForeign ? strings(constraint.fk_attrs) : [];
      const name = constraint.conname ?? constraintName(relation, ...columns, isForeign ? "fkey" : "check");
      const def = { Constraint: { ...constraint, conname: name, skip_validation: true, initially_valid: false } };
      return {
        steps: [
          { sql: single(context, { subtype: "AT_AddConstraint", def, behavior: "DROP_RESTRICT" }), lock: "short" },
          {
            comment: "Reads the whole table, but lets reads and writes carry on",
            sql: `ALTER TABLE ${table} VALIDATE CONSTRAINT ${quoteIdent(name)}`,
            lock: "none",
          },
        ],
        changes: [`Adds the ${isForeign ? "foreign key" : "CHECK"} as NOT VALID, then checks old rows in a separate step that blocks nobody.`],
      };
    }

    case "CONSTR_UNIQUE":
    case "CONSTR_PRIMARY": {
      const isPrimary = constraint.contype === "CONSTR_PRIMARY";
      const columns = strings(constraint.keys);
      if (constraint.including?.length || constraint.nulls_not_distinct || constraint.deferrable || constraint.without_overlaps) {
        return undefined;
      }
      const name = constraint.conname ?? (isPrimary ? constraintName(relation, "pkey") : constraintName(relation, ...columns, "key"));
      return {
        steps: [
          ...(isPrimary ? columns.flatMap((column) => notNullSteps(context, column)) : []),
          ...uniqueSteps(table, name, columns, isPrimary ? "PRIMARY KEY" : "UNIQUE"),
        ],
        changes: ["Builds the index with CONCURRENTLY, then attaches it as the constraint, which is instant."],
      };
    }

    default:
      return undefined;
  }
}

function uniqueSteps(table: string, name: string, columns: string[], kind: "UNIQUE" | "PRIMARY KEY"): Step[] {
  const quoted = quoteIdent(name);
  return [
    { sql: `CREATE UNIQUE INDEX CONCURRENTLY ${quoted} ON ${table} (${columns.map(quoteIdent).join(", ")})`, lock: "long" },
    { sql: `ALTER TABLE ${table} ADD CONSTRAINT ${quoted} ${kind} USING INDEX ${quoted}`, lock: "short" },
  ];
}

function addColumnPlan(cmd: AlterTableCmd, context: AlterContext): Plan | undefined {
  const { table, relation } = context;
  const column = (cmd.def as { ColumnDef: ColumnDef }).ColumnDef;
  const name = column.colname ?? "";
  const constraints = constraintsOf(column.constraints);
  const find = (type: Constraint["contype"]) => constraints.find((item) => item.contype === type);
  const type = strings(column.typeName?.names).at(-1) ?? "";
  const asIs: Step[] = [{ sql: single(context, cmd), lock: "short" }];

  if (find("CONSTR_GENERATED")?.generated_kind === "s") {
    return { steps: asIs, manual: ["A stored generated column always rewrites the table. Consider a normal column kept up to date by a trigger, or a view."] };
  }
  if (/^(small|big)?serial[248]?$/.test(type) || find("CONSTR_IDENTITY")) {
    return { steps: asIs, manual: ["Numbering existing rows rewrites the table. To avoid that, add a plain nullable column, give it a sequence as default, fill old rows in batches, then add the constraint."] };
  }

  const defaultValue = find("CONSTR_DEFAULT");
  const fallback = classifyDefault(defaultValue?.raw_expr);
  const required = find("CONSTR_NOTNULL");
  if ((required || find("CONSTR_PRIMARY")) && fallback.kind === "none") {
    return { steps: asIs, manual: [`Decide what existing rows should have in ${name}. Then add it with a default, or add it as nullable, fill it in, and set NOT NULL afterwards.`] };
  }

  const perRow = fallback.kind === "volatile" || fallback.kind === "unknown";
  const check = find("CONSTR_CHECK");
  const foreign = find("CONSTR_FOREIGN");
  const unique = find("CONSTR_UNIQUE") ?? find("CONSTR_PRIMARY");
  const isPrimary = unique?.contype === "CONSTR_PRIMARY";

  const moved = new Set<Constraint | undefined>([
    check,
    foreign,
    unique,
    ...(perRow ? [defaultValue, required] : []),
  ]);
  const plain: ColumnDef = {
    ...column,
    constraints: constraints.filter((item) => !moved.has(item)).map((item) => ({ Constraint: item })),
  };
  const addPlain: Node = { AlterTableCmd: { ...cmd, def: { ColumnDef: plain } } };
  const steps: Step[] = [{ sql: toSql({ AlterTableStmt: { ...context.alter, cmds: [addPlain] } }), lock: "short" }];
  const changes: string[] = [];

  if (perRow) {
    const quoted = quoteIdent(name);
    const value = expressionSql(defaultValue!.raw_expr!);
    // Set separately, a default applies to new rows only, so old rows are not rewritten.
    // Doing both in one statement leaves no gap in which a new row could miss it.
    steps[0].sql += `, ALTER COLUMN ${quoted} SET DEFAULT ${value}`;
    steps.push(
      {
        comment: batchNote(tableName(context.alter.relation)),
        sql: `UPDATE ${table} SET ${quoted} = ${value} WHERE id BETWEEN 1 AND ${BATCH_ROWS} AND ${quoted} IS NULL`,
        lock: "none",
      },
    );
    if (required || isPrimary) steps.push(...notNullSteps(context, name));
    changes.push("Adds an empty column first, then fills old rows in batches, so the table is never rewritten in one go.");
  }
  if (unique) {
    const key = unique.conname ?? (isPrimary ? constraintName(relation, "pkey") : constraintName(relation, name, "key"));
    steps.push(...uniqueSteps(table, key, [name], isPrimary ? "PRIMARY KEY" : "UNIQUE"));
    changes.push("Builds the index with CONCURRENTLY, then attaches it as the constraint, which is instant.");
  }
  for (const constraint of [check, foreign]) {
    if (!constraint) continue;
    const full: Constraint =
      constraint.contype === "CONSTR_FOREIGN"
        ? { ...constraint, fk_attrs: [{ String: { sval: name } }], conname: constraint.conname ?? constraintName(relation, name, "fkey") }
        : { ...constraint, conname: constraint.conname ?? constraintName(relation, name, "check") };
    const plan = constraintPlan(full, context);
    if (plan) {
      steps.push(...plan.steps);
      changes.push(...(plan.changes ?? []));
    }
  }
  return { steps, changes, manual: perRow ? [BATCH_MANUAL] : [] };
}

/** Expand and contract: add a second column, keep both in step, fill it, then swap names. */
function changeTypePlan(cmd: AlterTableCmd, context: AlterContext): Plan {
  const { table, relation } = context;
  const column = cmd.name ?? "";
  const definition = (cmd.def as { ColumnDef: ColumnDef }).ColumnDef;
  const next = constraintName(column, "new");
  const [old, fresh, previous] = [column, next, constraintName(column, "old")].map(quoteIdent);
  const sync = quoteIdent(constraintName(relation, column, "sync"));
  const newColumn: ColumnDef = { colname: next, typeName: definition.typeName, is_local: true };
  const typeSql = expressionSql({ TypeCast: { arg: { A_Const: { isnull: true } }, typeName: definition.typeName } });
  const type = /^CAST\(NULL AS (.*)\)$/.exec(typeSql)?.[1] ?? typeSql.replace(/^NULL::/, "");
  const converted = definition.raw_default ? expressionSql(definition.raw_default) : `${old}::${type}`;
  // Inside the trigger the row is called NEW. A custom USING expression may name the
  // column in ways we cannot safely edit, so let Postgres evaluate it over the row.
  const inTrigger = `(SELECT ${converted} FROM (SELECT NEW.*) AS changed)`;

  return {
    steps: [
      { sql: single(context, { subtype: "AT_AddColumn", def: { ColumnDef: newColumn }, behavior: "DROP_RESTRICT" }), lock: "short" },
      {
        comment: "Keeps the new column up to date while old rows are being filled in",
        sql: `CREATE FUNCTION ${sync}() RETURNS trigger LANGUAGE plpgsql AS $$\nBEGIN\n  NEW.${fresh} := ${inTrigger};\n  RETURN NEW;\nEND $$`,
        lock: "none",
      },
      { sql: `CREATE TRIGGER ${sync} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${sync}()`, lock: "short" },
      {
        comment: batchNote(tableName(context.alter.relation)),
        sql: `UPDATE ${table} SET ${fresh} = ${converted} WHERE id BETWEEN 1 AND ${BATCH_ROWS}`,
        lock: "none",
      },
      { comment: "Swap the columns once every row is filled in", sql: "BEGIN", lock: "short" },
      { sql: `DROP TRIGGER ${sync} ON ${table}`, lock: "short" },
      { sql: `ALTER TABLE ${table} RENAME COLUMN ${old} TO ${previous}`, lock: "short" },
      { sql: `ALTER TABLE ${table} RENAME COLUMN ${fresh} TO ${old}`, lock: "short" },
      { sql: "COMMIT", lock: "short" },
      { sql: `DROP FUNCTION ${sync}()`, lock: "none" },
    ],
    changes: [`Fills a second column in the background and swaps the names at the end, instead of rewriting the table under a lock.`],
    manual: [
      `Before the swap, recreate on the new column any index, default, NOT NULL or foreign key that ${column} has. Drop ${constraintName(column, "old")} once you are sure.`,
      BATCH_MANUAL,
    ],
  };
}
