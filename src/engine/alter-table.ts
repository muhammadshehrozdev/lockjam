import type { AlterTableCmd, AlterTableStmt, ColumnDef, Constraint } from "@pgsql/types";
import { classifyDefault, columnsProvenNotNull, constraintsOf, strings, tableName } from "./ast";
import type { Catalog } from "./catalog";
import type { Effect } from "./analyze";
import { stronger } from "./locks";
import type { LockMode, TableLock, Topic, Work } from "./types";

const TOPIC_ORDER: Topic[] = [
  "not-modelled",
  "rewrite",
  "index-build",
  "scan",
  "foreign-key",
  "brief-lock",
  "background",
  "no-impact",
];

const BRIEF =
  "The change itself takes milliseconds. The danger is waiting for the lock: while it waits behind a slow query, everything that arrives after it waits too.";

/** ALTER TABLE takes one lock and makes one pass for all of its subcommands. */
export function alterTable(statement: AlterTableStmt, catalog: Catalog): Effect {
  const table = tableName(statement.relation);
  if (statement.objtype === "OBJECT_SEQUENCE" || statement.objtype === "OBJECT_VIEW") {
    return { topic: "no-impact", title: "Change a sequence or view", why: "No table is locked." };
  }
  if (statement.objtype !== "OBJECT_TABLE") return notModelled("This kind of ALTER");

  const effects = (statement.cmds ?? []).map((node) =>
    "AlterTableCmd" in node ? subcommand(node.AlterTableCmd, table, statement.relation?.relname ?? "", catalog) : notModelled("This ALTER"),
  );
  if (effects.length === 1) return effects[0];

  const locks = new Map<string, TableLock>();
  for (const lock of effects.flatMap((effect) => effect.locks ?? [])) {
    const held = locks.get(lock.table);
    locks.set(lock.table, held ? { ...held, mode: stronger(held.mode, lock.mode) } : lock);
  }
  const titles = effects.map((effect) => effect.title);
  const lower = (title: string) => title[0].toLowerCase() + title.slice(1);
  return {
    topic: TOPIC_ORDER.find((topic) => effects.some((effect) => effect.topic === topic)) ?? "brief-lock",
    title:
      titles.length === 2
        ? `${titles[0]}, ${lower(titles[1])}`
        : `${titles[0]} and ${titles.length - 1} more changes`,
    why: [...new Set(effects.map((effect) => effect.why))].join(" "),
    notes: [...new Set(effects.flatMap((effect) => effect.notes ?? []))],
    locks: [...locks.values()],
    work: singlePass(effects.flatMap((effect) => effect.work ?? [])),
    error: effects.find((effect) => effect.error)?.error,
  };
}

/** A rewrite checks constraints on the way; otherwise all checks share one scan. */
function singlePass(work: Work[]): Work[] {
  const rewrite = work.find((item) => item.kind === "rewrite");
  const scan = work.find((item) => item.kind === "scan" && !item.foreignKey);
  const pass = rewrite ?? scan;
  return [
    ...(pass ? [pass] : []),
    ...work.filter((item) => item.kind === "index-build" || (item.kind === "scan" && item.foreignKey)),
  ];
}

export function notModelled(what: string): Effect {
  return {
    topic: "not-modelled",
    title: "Not modelled",
    why: `${what} is not something LockJam simulates, so its effect is missing from the result.`,
  };
}

function subcommand(cmd: AlterTableCmd, table: string, relation: string, catalog: Catalog): Effect {
  const lock = (mode: LockMode): TableLock[] => [{ table, mode }];
  const brief = (title: string, notes?: string[], mode: LockMode = "ACCESS EXCLUSIVE"): Effect => ({
    topic: "brief-lock",
    title,
    why: BRIEF,
    notes,
    locks: lock(mode),
  });
  const rewrite = (title: string, why: string, notes?: string[]): Effect => ({
    topic: "rewrite",
    title,
    why,
    notes,
    locks: lock("ACCESS EXCLUSIVE"),
    work: [{ kind: "rewrite", table }],
  });

  switch (cmd.subtype) {
    case "AT_AddColumn":
      return addColumn((cmd.def as { ColumnDef: ColumnDef }).ColumnDef, table, relation, catalog);

    case "AT_AddConstraint":
      return addConstraint((cmd.def as { Constraint: Constraint }).Constraint, table, catalog);

    case "AT_AlterColumnType":
      return rewrite(
        "Change a column's type",
        "Postgres writes a new copy of the whole table and rebuilds every index. Nothing can read or write the table until it finishes.",
        [
          "Some changes skip the rewrite, such as raising a varchar limit or going from varchar to text. The SQL does not show the old type, so this assumes the slow case.",
        ],
      );

    case "AT_SetNotNull": {
      const column = cmd.name ?? "";
      const proven = catalog.isNotNull(table, column);
      catalog.proveNotNull(table, [column]);
      if (proven) {
        return {
          ...brief("Set NOT NULL"),
          why: "A validated CHECK already proves there are no nulls, so Postgres skips the scan (version 12 and later).",
        };
      }
      return {
        topic: "scan",
        title: "Set NOT NULL",
        why: "Postgres reads every row to make sure none is null, and holds its strongest lock the whole time.",
        locks: lock("ACCESS EXCLUSIVE"),
        work: [{ kind: "scan", table }],
      };
    }

    case "AT_ValidateConstraint": {
      const known = catalog.constraint(table, cmd.name);
      catalog.proveNotNull(table, known?.provesNotNull ?? []);
      return {
        topic: "background",
        title: "Validate a constraint",
        why: "Postgres reads the whole table to check it, but with a light lock. Reads and writes carry on.",
        locks: [
          ...lock("SHARE UPDATE EXCLUSIVE"),
          ...(known?.references ? [{ table: known.references, mode: "ROW SHARE" as const }] : []),
        ],
        work: [{ kind: "scan", table, foreignKey: Boolean(known?.references) }],
      };
    }

    case "AT_DropConstraint": {
      const known = catalog.constraint(table, cmd.name);
      const effect = brief(
        "Drop a constraint",
        known ? undefined : ["If this is a foreign key, the table it points to is locked as well."],
      );
      if (known?.references) effect.locks!.push({ table: known.references, mode: "ACCESS EXCLUSIVE" });
      return effect;
    }

    case "AT_DropColumn":
      return brief("Drop a column", [
        "Application code that still uses this column fails as soon as this commits. Stop using it first.",
      ]);
    case "AT_ColumnDefault":
      return brief(cmd.def ? "Set a default" : "Drop a default");
    case "AT_DropNotNull":
      return brief("Allow nulls");

    case "AT_AddIdentity":
    case "AT_SetIdentity":
    case "AT_DropIdentity":
    case "AT_DropExpression":
    case "AT_SetStorage":
    case "AT_SetCompression":
    case "AT_ChangeOwner":
    case "AT_ReplicaIdentity":
      return brief("Change a table setting");
    case "AT_EnableRowSecurity":
    case "AT_DisableRowSecurity":
    case "AT_ForceRowSecurity":
    case "AT_NoForceRowSecurity":
      return brief("Change row-level security");

    case "AT_EnableTrig":
    case "AT_EnableAlwaysTrig":
    case "AT_EnableReplicaTrig":
    case "AT_DisableTrig":
    case "AT_EnableTrigAll":
    case "AT_DisableTrigAll":
    case "AT_EnableTrigUser":
    case "AT_DisableTrigUser":
      return {
        ...brief("Turn triggers on or off", undefined, "SHARE ROW EXCLUSIVE"),
        why: "Takes milliseconds. Writes pause for that moment and reads carry on.",
      };

    case "AT_SetStatistics":
    case "AT_SetRelOptions":
    case "AT_ResetRelOptions":
    case "AT_SetOptions":
    case "AT_ResetOptions":
    case "AT_ClusterOn":
    case "AT_DropCluster":
      return {
        topic: "background",
        title: "Change a storage setting",
        why: "Uses a light lock that reads and writes do not notice.",
        locks: lock("SHARE UPDATE EXCLUSIVE"),
      };

    case "AT_SetLogged":
    case "AT_SetUnLogged":
    case "AT_SetAccessMethod":
    case "AT_SetTableSpace":
      return rewrite(
        "Move or rewrite the table",
        "Postgres copies the whole table. Nothing can read or write it until the copy is done.",
      );

    default:
      return notModelled("This ALTER TABLE action");
  }
}

function addColumn(column: ColumnDef, table: string, relation: string, catalog: Catalog): Effect {
  const name = column.colname ?? "";
  const constraints = constraintsOf(column.constraints);
  const has = (type: Constraint["contype"]) => constraints.find((item) => item.contype === type);
  const type = strings(column.typeName?.names).at(-1) ?? "";
  const serial = /^(small|big)?serial[248]?$/.test(type);
  const generated = has("CONSTR_GENERATED");
  const fallback = classifyDefault(has("CONSTR_DEFAULT")?.raw_expr);
  const required = has("CONSTR_NOTNULL") ?? has("CONSTR_PRIMARY");

  const locks: TableLock[] = [{ table, mode: "ACCESS EXCLUSIVE" }];
  const work: Work[] = [];
  const notes: string[] = [];
  let topic: Topic = "brief-lock";
  let why = BRIEF;

  const mustRewrite =
    serial ||
    has("CONSTR_IDENTITY") !== undefined ||
    generated?.generated_kind === "s" ||
    fallback.kind === "volatile" ||
    fallback.kind === "unknown";

  if (mustRewrite) {
    topic = "rewrite";
    work.push({ kind: "rewrite", table });
    why =
      fallback.kind === "volatile"
        ? `${fallback.fn}() gives every row a different value, so Postgres writes a new copy of the whole table. Nothing can read or write it until that finishes.`
        : "Every existing row needs its own value, so Postgres writes a new copy of the whole table. Nothing can read or write it until that finishes.";
    if (fallback.kind === "unknown") {
      why =
        "If the default can differ from row to row, Postgres writes a new copy of the whole table. Nothing can read or write it until that finishes.";
      notes.push(
        `LockJam does not know the function ${fallback.fn}(), so it assumes the slow case. If the function is marked STABLE or IMMUTABLE, there is no rewrite.`,
      );
    }
  } else if (fallback.kind === "constant") {
    why = `Postgres stores the default once instead of writing it to every row, so this is quick at any table size. ${BRIEF}`;
  }
  if (generated?.generated_kind === "v") notes.push("Virtual generated columns need Postgres 18.");

  if (has("CONSTR_CHECK") && !mustRewrite) {
    topic = "scan";
    work.push({ kind: "scan", table });
    why = "The CHECK makes Postgres read every row, and nothing can use the table while it does.";
  }
  if (has("CONSTR_UNIQUE") || has("CONSTR_PRIMARY")) {
    if (!mustRewrite) {
      topic = "index-build";
      why = "UNIQUE needs an index, and nothing can use the table while Postgres builds it.";
    }
    work.push({ kind: "index-build", table, concurrent: false, indexes: 1 });
  }
  const foreignKey = has("CONSTR_FOREIGN");
  if (foreignKey) {
    const references = tableName(foreignKey.pktable);
    if (references !== table) locks.push({ table: references, mode: "SHARE ROW EXCLUSIVE" });
    // With no default every value is null, and Postgres knows nulls always pass.
    if (fallback.kind !== "none") {
      if (!mustRewrite) {
        topic = "scan";
        why = "Postgres checks every row against the other table, and nothing can use this table while it does.";
      }
      work.push({ kind: "scan", table, foreignKey: true });
    }
  }

  let error: string | undefined;
  if (required && fallback.kind === "none" && !mustRewrite && !generated) {
    error = `column "${name}" of relation "${relation}" contains null values`;
    why =
      "Existing rows would have no value for this column, so Postgres refuses unless the table is empty. Add a default, or add the column first and fill it in.";
    work.length = 0;
  } else if (required || serial || has("CONSTR_IDENTITY")) {
    catalog.proveNotNull(table, [name]);
  }
  return { topic, title: "Add a column", why, notes, locks, work, error };
}

function addConstraint(constraint: Constraint, table: string, catalog: Catalog): Effect {
  const later = Boolean(constraint.skip_validation);
  const name = constraint.conname;
  const strongest: TableLock[] = [{ table, mode: "ACCESS EXCLUSIVE" }];
  const notValid = (title: string, locks: TableLock[]): Effect => ({
    topic: "brief-lock",
    title: `${title}, without checking old rows`,
    why: "NOT VALID applies the rule to new rows only, so there is nothing to read now. Validate it in a later step.",
    locks,
  });

  switch (constraint.contype) {
    case "CONSTR_CHECK":
    case "CONSTR_NOTNULL": {
      const isCheck = constraint.contype === "CONSTR_CHECK";
      const provesNotNull = isCheck ? columnsProvenNotNull(constraint.raw_expr) : strings(constraint.keys);
      catalog.addConstraint(table, name, { provesNotNull });
      const title = isCheck ? "Add a CHECK" : "Add NOT NULL";
      if (later) return notValid(title, strongest);
      const proven = !isCheck && provesNotNull.every((column) => catalog.isNotNull(table, column));
      catalog.proveNotNull(table, provesNotNull);
      if (proven) return { topic: "brief-lock", title, why: BRIEF, locks: strongest };
      return {
        topic: "scan",
        title,
        why: "Postgres reads every row to check the rule, and holds its strongest lock the whole time.",
        locks: strongest,
        work: [{ kind: "scan", table }],
      };
    }

    case "CONSTR_FOREIGN": {
      const references = tableName(constraint.pktable);
      catalog.addConstraint(table, name, { provesNotNull: [], references });
      const locks: TableLock[] = [{ table, mode: "SHARE ROW EXCLUSIVE" }];
      if (references !== table) locks.push({ table: references, mode: "SHARE ROW EXCLUSIVE" });
      if (later) return notValid("Add a foreign key", locks);
      return {
        topic: "foreign-key",
        title: "Add a foreign key",
        why: `Postgres checks every row in ${table} against ${references}. Until it finishes, writes to both tables wait. Reads carry on.`,
        locks,
        work: [{ kind: "scan", table, foreignKey: true }],
      };
    }

    case "CONSTR_PRIMARY":
    case "CONSTR_UNIQUE":
    case "CONSTR_EXCLUSION": {
      const isPrimary = constraint.contype === "CONSTR_PRIMARY";
      const title = isPrimary
        ? "Add a primary key"
        : constraint.contype === "CONSTR_UNIQUE"
          ? "Add a unique constraint"
          : "Add an exclusion constraint";
      if (constraint.indexname) {
        return {
          topic: "brief-lock",
          title: `${title} from an existing index`,
          why: BRIEF,
          notes: isPrimary
            ? ["If the columns are not already NOT NULL, Postgres also reads the whole table under this lock."]
            : undefined,
          locks: strongest,
        };
      }
      const columns = strings(constraint.keys);
      const readsForNulls = isPrimary && !columns.every((column) => catalog.isNotNull(table, column));
      if (isPrimary) catalog.proveNotNull(table, columns);
      return {
        topic: "index-build",
        title,
        why: "Postgres builds the index behind this constraint while holding its strongest lock. Nothing can read or write the table until it finishes.",
        locks: strongest,
        work: [
          { kind: "index-build", table, concurrent: false, indexes: 1 },
          ...(readsForNulls ? [{ kind: "scan" as const, table }] : []),
        ],
      };
    }

    default:
      return notModelled("This kind of constraint");
  }
}
