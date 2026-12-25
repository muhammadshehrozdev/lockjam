import type { Node } from "@pgsql/types";
import { alterTable, notModelled } from "./alter-table";
import { changesDataInWith, constraintsOf, listItems, qualifiedName, rowLimit, settingSeconds, strings, tableName, unknownFunction } from "./ast";
import { Catalog } from "./catalog";
import { LOCK_MODES, type Analysis, type AnalyzedStatement, type LockMode, type ParsedStatement, type TableLock, type Topic, type Work } from "./types";

/** What one statement does. Fields left out mean "nothing". */
export interface Effect {
  topic: Topic;
  title: string;
  why: string;
  notes?: string[];
  locks?: TableLock[];
  work?: Work[];
  error?: string;
  allowedInTransaction?: boolean;
  lockTimeout?: AnalyzedStatement["lockTimeout"];
}

export interface AnalyzeOptions {
  /** Most migration tools wrap each file in one transaction. */
  wrapInTransaction: boolean;
}

export function analyze(parsed: ParsedStatement[], options: AnalyzeOptions): Analysis {
  const catalog = new Catalog();
  const units = groupByTransaction(parsed, options);
  const tables = new Set<string>();

  const statements = parsed.map((statement, index): AnalyzedStatement => {
    const unit = units.find(({ from, to }) => index >= from && index <= to)!;
    const effect = describe(statement.node, catalog, unit.transaction);
    // Nobody is using a table this migration created, so locks and work on it cost nothing.
    const isExisting = (item: { table: string }) => !catalog.isNew(item.table);
    const byOriginalName = <T extends { table: string }>(item: T): T => ({
      ...item,
      table: catalog.original(item.table),
    });
    const locks = (effect.locks ?? []).filter(isExisting).map(byOriginalName);
    const work = (effect.work ?? []).filter(isExisting).map(byOriginalName);
    applyRename(statement.node, catalog);
    for (const { table } of locks) tables.add(table);

    const onlyNewTables = Boolean(effect.locks?.length) && locks.length === 0;
    const allowedInTransaction = effect.allowedInTransaction ?? true;
    return {
      ...statement,
      topic: onlyNewTables ? "new-table" : effect.topic,
      title: effect.title,
      why: onlyNewTables
        ? "This table was created in the same migration, so nobody is using it yet."
        : effect.why,
      notes: onlyNewTables ? [] : (effect.notes ?? []),
      locks,
      work,
      allowedInTransaction,
      lockTimeout: effect.lockTimeout,
      error:
        unit.transaction && !allowedInTransaction
          ? "cannot run inside a transaction block"
          : onlyNewTables
            ? undefined
            : effect.error,
    };
  });
  return { statements, units, tables: [...tables] };
}

function groupByTransaction(parsed: ParsedStatement[], options: AnalyzeOptions): Analysis["units"] {
  const kinds = parsed.map(({ node }) => ("TransactionStmt" in node ? node.TransactionStmt.kind : undefined));
  const isBegin = (kind: string | undefined) => kind === "TRANS_STMT_BEGIN" || kind === "TRANS_STMT_START";
  if (options.wrapInTransaction && parsed.length > 0 && !kinds.some(isBegin)) {
    return [{ from: 0, to: parsed.length - 1, transaction: true }];
  }
  const units: Analysis["units"] = [];
  let openedAt: number | undefined;
  kinds.forEach((kind, index) => {
    if (openedAt === undefined && isBegin(kind)) {
      openedAt = index;
    } else if (openedAt === undefined) {
      units.push({ from: index, to: index, transaction: false });
    } else if (kind === "TRANS_STMT_COMMIT" || kind === "TRANS_STMT_ROLLBACK") {
      units.push({ from: openedAt, to: index, transaction: true });
      openedAt = undefined;
    }
  });
  if (openedAt !== undefined) units.push({ from: openedAt, to: parsed.length - 1, transaction: true });
  return units;
}

function applyRename(node: Node, catalog: Catalog): void {
  if (!("RenameStmt" in node) || node.RenameStmt.renameType !== "OBJECT_TABLE") return;
  const { relation, newname } = node.RenameStmt;
  catalog.renameTable(tableName(relation), tableName({ ...relation, relname: newname }));
}

const NO_TABLE_LOCK = new Set([
  "AlterEnumStmt", "AlterFunctionStmt", "AlterRoleStmt", "AlterSeqStmt", "AlterDefaultPrivilegesStmt",
  "CommentStmt", "CompositeTypeStmt", "CreateDomainStmt", "CreateEnumStmt", "CreateExtensionStmt",
  "CreateFunctionStmt", "CreateRangeStmt", "CreateRoleStmt", "CreateSchemaStmt", "CreateSeqStmt",
  "CreateStatsStmt", "DefineStmt", "GrantRoleStmt", "GrantStmt", "VariableShowStmt",
]);

const VIEW_NOTE = "If the view already exists and a slow query is reading it, other queries on the view wait too. That is not simulated.";

function describe(node: Node, catalog: Catalog, inTransaction: boolean): Effect {
  const type = Object.keys(node)[0];
  if (NO_TABLE_LOCK.has(type)) {
    return { topic: "no-impact", title: "No effect on traffic", why: "This does not block reads or writes on any table." };
  }

  if (changesDataInWith(node)) return notModelled("Changing rows inside a WITH query");

  if ("ViewStmt" in node) {
    return {
      topic: "no-impact",
      title: "Create a view",
      why: "The tables behind it are not blocked.",
      notes: node.ViewStmt.replace ? [VIEW_NOTE] : [],
    };
  }

  if ("AlterTableStmt" in node) return alterTable(node.AlterTableStmt, catalog);

  if ("IndexStmt" in node) {
    const { relation, idxname, concurrent, unique } = node.IndexStmt;
    const table = tableName(relation);
    if (idxname) catalog.addIndex(qualifiedName(relation?.schemaname ? [relation.schemaname, idxname] : [idxname]), table);
    if (concurrent) {
      return {
        topic: "background",
        title: "Build an index in the background",
        why: "Postgres reads the table twice so that reads and writes can carry on. Slower to finish, but nobody waits.",
        notes: [
          unique
            ? "If it fails, for example because of duplicate values, it leaves an invalid index behind. Drop that before trying again."
            : "If it is interrupted it leaves an invalid index behind. Drop that before trying again.",
        ],
        locks: [{ table, mode: "SHARE UPDATE EXCLUSIVE" }],
        work: [{ kind: "index-build", table, concurrent: true, indexes: 1 }],
        allowedInTransaction: false,
      };
    }
    return {
      topic: "index-build",
      title: "Build an index",
      why: `Reads carry on, but every insert, update and delete on ${table} waits until the index is finished.`,
      locks: [{ table, mode: "SHARE" }],
      work: [{ kind: "index-build", table, concurrent: false, indexes: 1 }],
    };
  }

  if ("CreateStmt" in node) {
    const { relation, tableElts, constraints, inhRelations, partbound } = node.CreateStmt;
    const table = tableName(relation);
    catalog.createTable(table);
    const columns = (tableElts ?? []).flatMap((item) => ("ColumnDef" in item ? [item.ColumnDef] : []));
    const references = [
      ...constraintsOf(tableElts),
      ...constraintsOf(constraints),
      ...columns.flatMap((column) => constraintsOf(column.constraints)),
    ].flatMap((item) => (item.contype === "CONSTR_FOREIGN" ? [tableName(item.pktable)] : []));
    const parents = (inhRelations ?? []).flatMap((item) => ("RangeVar" in item ? [tableName(item.RangeVar)] : []));
    const locks: TableLock[] = [
      ...[...new Set(references)]
        .filter((name) => name !== table)
        .map((name) => ({ table: name, mode: "SHARE ROW EXCLUSIVE" as const })),
      ...parents.map((name) => ({
        table: name,
        mode: (partbound ? "ACCESS EXCLUSIVE" : "SHARE UPDATE EXCLUSIVE") as LockMode,
      })),
    ];
    if (locks.length === 0) {
      return { topic: "new-table", title: "Create a table", why: "Nobody is using a new table yet, so nobody waits." };
    }
    return {
      topic: "brief-lock",
      title: partbound ? "Create a partition" : "Create a table with a foreign key",
      why: partbound
        ? "Adding a partition briefly takes the strongest lock on the parent table."
        : "The new table affects nobody, but the foreign key briefly stops writes to the table it points to.",
      locks,
    };
  }

  if ("CreateTableAsStmt" in node) {
    catalog.createTable(tableName(node.CreateTableAsStmt.into?.rel));
    if (inTransaction) return notModelled("How long this query runs while the transaction keeps its locks");
    return { topic: "new-table", title: "Create a table from a query", why: "It only reads the source tables, so nobody waits." };
  }

  if ("DropStmt" in node) {
    const { removeType, objects, concurrent, behavior } = node.DropStmt;
    const names = (objects ?? []).map((item) => strings(listItems(item)));
    const cascade = behavior === "DROP_CASCADE";
    if (removeType === "OBJECT_INDEX") {
      const mode: LockMode = concurrent ? "SHARE UPDATE EXCLUSIVE" : "ACCESS EXCLUSIVE";
      return {
        topic: concurrent ? "background" : "brief-lock",
        title: concurrent ? "Drop an index in the background" : "Drop an index",
        why: concurrent
          ? "Waits for running queries to finish with the index, without holding anyone up."
          : "Dropping is quick, but it needs the strongest lock on the table. While it waits for a slow query, everything behind it waits too.",
        locks: names.map((parts) => ({ table: catalog.tableOfIndex(qualifiedName(parts)), mode })),
        allowedInTransaction: !concurrent,
      };
    }
    if (removeType === "OBJECT_TABLE") {
      return {
        topic: "brief-lock",
        title: "Drop a table",
        why: "Quick, but it needs the strongest lock on the table.",
        notes: [
          "This deletes the data. Application code that still uses the table fails.",
          cascade
            ? "Tables linked to it by a foreign key, in either direction, are locked as well. Those are not simulated."
            : "If the table has foreign keys, the tables they point to are locked as well.",
        ],
        locks: names.map((parts) => ({ table: qualifiedName(parts), mode: "ACCESS EXCLUSIVE" })),
      };
    }
    if (removeType === "OBJECT_TRIGGER" || removeType === "OBJECT_POLICY" || removeType === "OBJECT_RULE") {
      return {
        topic: "brief-lock",
        title: removeType === "OBJECT_TRIGGER" ? "Drop a trigger" : "Drop a policy or rule",
        why: "Quick, but it needs the strongest lock on the table.",
        locks: names.map((parts) => ({ table: qualifiedName(parts.slice(0, -1)), mode: "ACCESS EXCLUSIVE" })),
      };
    }
    // Whatever depends on it goes too, and that can include columns and whole tables.
    if (cascade) return notModelled("What CASCADE drops along the way");
    const isView = removeType === "OBJECT_VIEW" || removeType === "OBJECT_MATVIEW";
    return { topic: "no-impact", title: "No effect on traffic", why: "No table is locked.", notes: isView ? [VIEW_NOTE] : [] };
  }

  if ("RenameStmt" in node) {
    const { renameType, relation } = node.RenameStmt;
    if (renameType !== "OBJECT_TABLE" && renameType !== "OBJECT_COLUMN" && renameType !== "OBJECT_TABCONSTRAINT") {
      return { topic: "no-impact", title: "Rename", why: "Reads and writes are not blocked.", notes: renameType === "OBJECT_VIEW" ? [VIEW_NOTE] : [] };
    }
    return {
      topic: "brief-lock",
      title: renameType === "OBJECT_TABLE" ? "Rename a table" : renameType === "OBJECT_COLUMN" ? "Rename a column" : "Rename a constraint",
      why: "Takes milliseconds, but it needs the strongest lock on the table.",
      notes:
        renameType === "OBJECT_TABCONSTRAINT"
          ? undefined
          : ["Application code that still uses the old name fails as soon as this commits."],
      locks: [{ table: tableName(relation), mode: "ACCESS EXCLUSIVE" }],
    };
  }

  if ("CreateTrigStmt" in node) {
    return {
      topic: "brief-lock",
      title: "Create a trigger",
      why: "Takes milliseconds. Writes pause for that moment and reads carry on.",
      locks: [{ table: tableName(node.CreateTrigStmt.relation), mode: "SHARE ROW EXCLUSIVE" }],
    };
  }

  if ("CreatePolicyStmt" in node || "AlterPolicyStmt" in node) {
    const relation = "CreatePolicyStmt" in node ? node.CreatePolicyStmt.table : node.AlterPolicyStmt.table;
    return {
      topic: "brief-lock",
      title: "Change a row-level security policy",
      why: "Takes milliseconds, but it needs the strongest lock on the table.",
      locks: [{ table: tableName(relation), mode: "ACCESS EXCLUSIVE" }],
    };
  }

  if ("TruncateStmt" in node) {
    const tables = (node.TruncateStmt.relations ?? []).flatMap((item) => ("RangeVar" in item ? [tableName(item.RangeVar)] : []));
    return {
      topic: "brief-lock",
      title: "Empty a table",
      why: "Quick, but it needs the strongest lock on the table.",
      notes: [
        "This deletes every row.",
        ...(node.TruncateStmt.behavior === "DROP_CASCADE"
          ? ["CASCADE also locks and empties every table with a foreign key to it. Those are not simulated."]
          : []),
      ],
      locks: tables.map((table) => ({ table, mode: "ACCESS EXCLUSIVE" })),
    };
  }

  if ("UpdateStmt" in node || "DeleteStmt" in node) {
    const isUpdate = "UpdateStmt" in node;
    const { relation, whereClause } = isUpdate ? node.UpdateStmt : node.DeleteStmt;
    const table = tableName(relation);
    const limit = rowLimit(whereClause);
    const verb = isUpdate ? "Update" : "Delete";
    return {
      topic: "backfill",
      title: limit !== undefined ? `${verb} a small batch of rows` : whereClause ? `${verb} rows` : `${verb} every row`,
      why:
        limit !== undefined
          ? "Only these rows are locked, and only for a moment. Anything else in the table carries on."
          : "Each row stays locked from the moment it is changed until the transaction commits. Writes to those rows wait; reads carry on.",
      notes:
        limit === undefined && whereClause
          ? ["The SQL does not show how many rows match, so this assumes all of them."]
          : [],
      locks: [{ table, mode: "ROW EXCLUSIVE" }],
      work: [{ kind: "row-write", table, rows: limit ?? "all" }],
    };
  }

  if ("InsertStmt" in node) {
    const select = node.InsertStmt.selectStmt;
    const fromQuery = select && "SelectStmt" in select && Boolean(select.SelectStmt.fromClause?.length);
    if (fromQuery && inTransaction) return notModelled("How long this query runs while the transaction keeps its locks");
    return {
      topic: "no-impact",
      title: "Insert rows",
      why: "New rows do not block anyone.",
      locks: [{ table: tableName(node.InsertStmt.relation), mode: "ROW EXCLUSIVE" }],
    };
  }

  if ("SelectStmt" in node) {
    const unknown = unknownFunction(node);
    if (unknown) return notModelled(`What the function ${unknown} does`);
    if (inTransaction && node.SelectStmt.fromClause?.length) {
      return notModelled("How long this query runs while the transaction keeps its locks");
    }
    return { topic: "no-impact", title: "Read data", why: "Reading does not block anyone." };
  }

  if ("VacuumStmt" in node) {
    const { options, rels, is_vacuumcmd } = node.VacuumStmt;
    const full = (options ?? []).some((item) => "DefElem" in item && item.DefElem.defname === "full");
    const tables = (rels ?? []).flatMap((item) =>
      "VacuumRelation" in item ? [tableName(item.VacuumRelation.relation)] : [],
    );
    if (full && tables.length === 0) return notModelled("VACUUM FULL on the whole database");
    if (full) {
      return {
        topic: "rewrite",
        title: "Rewrite the table to free space",
        why: "VACUUM FULL writes a new copy of the table. Nothing can read or write it until that finishes.",
        locks: tables.map((table) => ({ table, mode: "ACCESS EXCLUSIVE" })),
        work: tables.map((table) => ({ kind: "rewrite", table })),
        allowedInTransaction: false,
      };
    }
    return {
      topic: "background",
      title: is_vacuumcmd ? "Vacuum" : "Refresh statistics",
      why: "Runs in the background without blocking reads or writes.",
      locks: tables.map((table) => ({ table, mode: "SHARE UPDATE EXCLUSIVE" })),
      allowedInTransaction: !is_vacuumcmd,
    };
  }

  if ("ClusterStmt" in node) {
    if (!node.ClusterStmt.relation) return notModelled("CLUSTER on the whole database");
    const table = tableName(node.ClusterStmt.relation);
    return {
      topic: "rewrite",
      title: "Reorder the table on disk",
      why: "CLUSTER writes a new copy of the table. Nothing can read or write it until that finishes.",
      locks: [{ table, mode: "ACCESS EXCLUSIVE" }],
      work: [{ kind: "rewrite", table }],
    };
  }

  if ("ReindexStmt" in node) {
    const { kind, relation, params } = node.ReindexStmt;
    if (kind !== "REINDEX_OBJECT_TABLE" && kind !== "REINDEX_OBJECT_INDEX") return notModelled("REINDEX on more than one table");
    const wholeTable = kind === "REINDEX_OBJECT_TABLE";
    const table = wholeTable ? tableName(relation) : catalog.tableOfIndex(tableName(relation));
    const concurrent = (params ?? []).some((item) => "DefElem" in item && item.DefElem.defname === "concurrently");
    return {
      topic: concurrent ? "background" : "index-build",
      title: concurrent ? "Rebuild indexes in the background" : wholeTable ? "Rebuild every index" : "Rebuild an index",
      why: concurrent
        ? "Builds a fresh copy next to the old one, so reads and writes carry on."
        : "Writes wait until it finishes. Reads usually wait too, because planning any query on the table needs to open the index being rebuilt.",
      locks: [
        concurrent ? { table, mode: "SHARE UPDATE EXCLUSIVE" } : { table, mode: "SHARE", alsoBlocksReads: true },
      ],
      work: [{ kind: "index-build", table, concurrent, indexes: wholeTable ? "all" : 1 }],
      allowedInTransaction: !concurrent,
    };
  }

  if ("LockStmt" in node) {
    const mode = LOCK_MODES[(node.LockStmt.mode ?? 8) - 1];
    const tables = (node.LockStmt.relations ?? []).flatMap((item) => ("RangeVar" in item ? [tableName(item.RangeVar)] : []));
    return {
      topic: "brief-lock",
      title: "Lock a table",
      why: `Takes ${mode} and keeps it until the transaction ends.`,
      locks: tables.map((table) => ({ table, mode })),
    };
  }

  if ("TransactionStmt" in node) {
    const kind = node.TransactionStmt.kind;
    if (kind === "TRANS_STMT_PREPARE") return notModelled("How long a prepared transaction keeps its locks");
    const title = kind === "TRANS_STMT_COMMIT" ? "Commit" : kind === "TRANS_STMT_ROLLBACK" ? "Roll back" : "Transaction";
    return { topic: "transaction", title, why: "Locks taken inside a transaction are kept until it ends." };
  }

  if ("VariableSetStmt" in node) {
    const { name, kind, args, is_local } = node.VariableSetStmt;
    if (name === "lock_timeout") {
      const seconds = kind === "VAR_SET_VALUE" ? settingSeconds(args?.[0]) : null;
      if (seconds === undefined) return notModelled("This lock_timeout value");
      return {
        topic: "setting",
        title: "Set lock_timeout",
        why:
          seconds === null
            ? "Statements wait for a lock as long as it takes."
            : "If a statement cannot get its lock in time it gives up, and the requests queued behind it go through.",
        lockTimeout: { seconds, local: Boolean(is_local) },
      };
    }
    if (name === "statement_timeout" || name === "transaction_timeout") return notModelled(`${name}`);
    return { topic: "setting", title: "Change a setting", why: "No table is locked." };
  }

  return notModelled("This statement");
}
