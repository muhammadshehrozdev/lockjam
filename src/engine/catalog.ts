export interface KnownConstraint {
  provesNotNull: string[];
  /** The table a foreign key points to. */
  references?: string;
}

/**
 * What the migration itself has told us so far. Later statements depend on it:
 * an index on a table created two lines up affects nobody, and SET NOT NULL is
 * instant once a validated CHECK proves there are no nulls.
 */
export class Catalog {
  private created = new Set<string>();
  private renamed = new Map<string, string>();
  private indexTable = new Map<string, string>();
  private constraints = new Map<string, KnownConstraint>();
  private notNull = new Set<string>();

  /** The name the table had before this migration. Traffic is configured under that name. */
  original(table: string): string {
    return this.renamed.get(table) ?? table;
  }

  createTable(table: string): void {
    this.created.add(table);
    this.renamed.delete(table);
  }

  isNew(table: string): boolean {
    return this.created.has(table);
  }

  renameTable(from: string, to: string): void {
    if (this.created.delete(from)) {
      this.created.add(to);
      this.renamed.delete(to);
    } else {
      this.renamed.set(to, this.original(from));
      this.created.delete(to);
    }
  }

  addIndex(index: string, table: string): void {
    this.indexTable.set(index, table);
  }

  /** DROP INDEX does not say which table it is about, and the tool will not guess. */
  tableOfIndex(index: string): string {
    return this.indexTable.get(index) ?? `the table of ${index}`;
  }

  addConstraint(table: string, name: string | undefined, constraint: KnownConstraint): void {
    if (name) this.constraints.set(`${table} ${name}`, constraint);
  }

  constraint(table: string, name: string | undefined): KnownConstraint | undefined {
    return this.constraints.get(`${table} ${name}`);
  }

  proveNotNull(table: string, columns: string[]): void {
    for (const column of columns) this.notNull.add(`${table} ${column}`);
  }

  isNotNull(table: string, column: string): boolean {
    return this.notNull.has(`${table} ${column}`);
  }
}
