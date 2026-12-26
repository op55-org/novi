import type { IntrospectedTable } from "@novi/connectors";
import { isStorable, type SyncProgress } from "@novi/core";

/**
 * A source's listing as Novi's own tables can hold it (`isStorable` in
 * core). A name is how a table or a column is found again, so one the
 * database cannot hold is left out, counted, and told to an administrator:
 * it is never kept under other text. Nothing else leaves a table or a
 * column out: a comment or a type's own words that cannot be held are left
 * out alone, and the column keeps the kind the driver read.
 *
 * What holds a name that was left out was not read in full, and what a
 * round has not read stays as it was:
 *
 * | Left out | Not read in full | So these are not marked gone |
 * | --- | --- | --- |
 * | A column | Its table | The table's fields |
 * | A table | Its schema | The schema's tables |
 * | A schema (each of its tables) | The source | Tables of schemas the listing did not name |
 */

/** What a round left out, for a person: how many of each. */
export type LeftOut = NonNullable<SyncProgress["leftOut"]>;

const NONE: LeftOut = { schemas: 0, tables: 0, columns: 0, inSchema: false };

/** A table of a listing, as it can be held. */
export interface HeldTable {
  table: IntrospectedTable;
  /** Whether every column the listing gave it is here. */
  whole: boolean;
  /** The columns whose type is told in words that cannot be held: `databaseType` is empty. */
  untold: ReadonlySet<string>;
}

/** A schema the listing has moved past. */
export interface PassedSchema {
  schema: string | null;
  /** Whether every table the listing gave it was held. */
  whole: boolean;
}

/** Whether anything was left out. */
export const leftAnyOut = (out: LeftOut): boolean =>
  out.schemas > 0 || out.tables > 0 || out.columns > 0;

const counted = (count: number, one: string, more: string): string | null =>
  count === 0 ? null : count === 1 ? `1 ${one}` : `${count.toLocaleString("en-US")} ${more}`;

/** What an administrator reads about what a sync left out: how much, why, and what to do. */
export function leftOutWords(out: LeftOut): string {
  const parts = [
    counted(out.schemas, "schema", "schemas"),
    counted(out.tables, "table", "tables"),
    counted(out.columns, "column", "columns"),
  ].filter((part) => part !== null);
  const last = parts.pop();
  const what = parts.length === 0 ? last : `${parts.join(", ")} and ${last}`;
  const [names, them] =
    out.schemas + out.tables + out.columns === 1
      ? ["its name holds", "it"]
      : ["their names hold", "them"];
  return `Novi left out ${what}, because ${names} a hidden or broken character that cannot be saved. Rename ${them} in the database, then sync again. Everything else was read, and the tables and fields found there before are kept.`;
}

/** A name, or a comment, the database holds; null when it cannot. */
const kept = (text: string | null) => (text !== null && isStorable(text) ? text : null);

/**
 * One table as it can be held, and how many of its columns were left out.
 * A type's words are no name: the column is kept, of the kind the driver
 * read, without them. Nor is what a driver says of how a column groups: one
 * that says it in words that cannot be held has not shown it.
 *
 * Its keys name only columns that are here. A sort or partition key says
 * how the first of its columns order the rows, so it is kept up to one
 * that was left out. A primary key says that all of its columns together
 * tell one row from another, which no part of it does: with one left out,
 * the table has none. A foreign key is one column's, and goes with either
 * of its ends, and the table's main time goes with its column.
 */
export function heldTable(table: IntrospectedTable): HeldTable & { without: number } {
  const columns = table.columns.filter((column) => isStorable(column.name));
  const lost = table.columns.filter((column) => !isStorable(column.name));
  const leading = (key: string[]) => {
    const end = key.findIndex((name) => !isStorable(name));
    return end < 0 ? key : key.slice(0, end);
  };
  const enforced = !lost.some((column) => column.primaryKey);
  const declared = !lost.some((column) => column.declaredPrimaryKey);
  return {
    table: {
      ...table,
      description: kept(table.description),
      columns: columns.map(({ exactGrouping, ...column }) => ({
        ...column,
        ...(exactGrouping === true || (exactGrouping && isStorable(exactGrouping))
          ? { exactGrouping }
          : {}),
        databaseType: kept(column.databaseType) ?? "",
        description: kept(column.description),
        primaryKey: column.primaryKey && enforced,
        declaredPrimaryKey: column.declaredPrimaryKey && declared,
      })),
      foreignKeys: table.foreignKeys.filter(({ column, references }) =>
        [column, references.schema, references.table, references.column].every(
          (name) => name === null || isStorable(name),
        ),
      ),
      partitionKey: leading(table.partitionKey),
      sortKey: leading(table.sortKey),
      mainTime: kept(table.mainTime),
    },
    whole: lost.length === 0,
    untold: new Set(
      columns.filter((column) => !isStorable(column.databaseType)).map((column) => column.name),
    ),
    without: lost.length,
  };
}

/**
 * Follows a pass's listing page by page: what can be held of it, the
 * schemas it has moved past, and what it left out. A round's next pass goes
 * on from the last table this one could name, so what was left out after
 * that table is counted only once the listing goes on past it: a pass that
 * stops there gives it to the next one to list again.
 */
export class ListingWalk {
  /** What was left out since the last table that was held: a table, by its schema, or a schema. */
  #waiting: { schema: string | null }[] = [];
  /** The schema the listing is in; null before its first table. */
  #current: PassedSchema | null;
  /** The schema left out last, so that each is counted once. */
  #schemaOut: string | null = null;
  /** The schemas moved past. */
  readonly passed = new Set<string | null>();
  /** What the round left out, up to the last table held. */
  leftOut: LeftOut;

  /**
   * `from` is where a listing that resumes begins: in the schema of the
   * last table the round listed, with what the round had left out by then.
   */
  constructor(from: { schema: string | null; leftOut?: LeftOut | undefined } | null) {
    this.leftOut = from?.leftOut ?? NONE;
    this.#current = from === null ? null : { schema: from.schema, whole: !this.leftOut.inSchema };
  }

  /**
   * The next page. `chosen` are the schemas an administrator limited the
   * source to: a driver that does not filter by them is filtered here.
   * Gives the tables to record, the schemas the page moved past, and the
   * last table listed that can be named (null when the page has none).
   */
  page(
    listed: readonly IntrospectedTable[],
    chosen: readonly string[] | null,
  ): {
    tables: HeldTable[];
    passed: PassedSchema[];
    last: { schema: string | null; name: string } | null;
  } {
    const tables: HeldTable[] = [];
    const passed: PassedSchema[] = [];
    let last: { schema: string | null; name: string } | null = null;
    for (const given of listed) {
      const wanted = chosen === null || (given.schema !== null && chosen.includes(given.schema));
      if (![given.schema, given.name].every((name) => name === null || isStorable(name))) {
        if (wanted) this.#waiting.push({ schema: given.schema });
        continue;
      }
      last = { schema: given.schema, name: given.name };
      this.#settle(passed);
      if (!wanted) continue;
      this.#enter(given.schema, passed);
      const { without, ...held } = heldTable(given);
      if (without > 0) this.#count({ columns: this.leftOut.columns + without });
      tables.push(held);
    }
    return { tables, passed, last };
  }

  /** The listing ended: the schemas not yet given as passed, the last one included. */
  end(): PassedSchema[] {
    const passed: PassedSchema[] = [];
    this.#settle(passed);
    if (this.#current !== null) passed.push(this.#current);
    this.#current = null;
    return passed;
  }

  /** The listing went on past what was left out: it is counted, and where it was is not whole. */
  #settle(passed: PassedSchema[]): void {
    for (const { schema } of this.#waiting) {
      if (schema !== null && !isStorable(schema)) {
        if (schema !== this.#schemaOut) this.#count({ schemas: this.leftOut.schemas + 1 });
        this.#schemaOut = schema;
        continue;
      }
      this.#enter(schema, passed);
      if (this.#current !== null) this.#current.whole = false;
      this.#count({ tables: this.leftOut.tables + 1, inSchema: true });
    }
    this.#waiting = [];
  }

  /** The listing is in `schema`: the one before, if it is another, was moved past. */
  #enter(schema: string | null, passed: PassedSchema[]): void {
    const before = this.#current;
    if (before?.schema === schema && before !== null) return;
    if (before !== null && !this.passed.has(before.schema)) {
      passed.push(before);
      this.passed.add(before.schema);
    }
    this.#current = { schema, whole: true };
    if (this.leftOut.inSchema) this.#count({ inSchema: false });
  }

  #count(change: Partial<LeftOut>): void {
    this.leftOut = { ...this.leftOut, ...change };
  }
}
