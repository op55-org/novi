import { type Query, querySchema } from "@novi/core";
import { followsForeignKeys, requiredMetadata } from "@novi/query";
import { type SQL, sql } from "drizzle-orm";
import { type Executor, rowsOf } from "./database.ts";

/**
 * What a question's query reads, kept beside it so a list can decide data
 * access in its statement (`access/statements.ts`):
 *
 * - `readTables`: every table the query reads itself (its source, its
 *   joins' sources, and the tables it reaches through foreign keys), as
 *   the query pipeline resolves them; none for SQL, which needs the whole
 *   source.
 * - `builtOn`: the saved questions it is built on, directly; null for none.
 * - `readsBasis`: for a query that follows foreign keys, what its tables
 *   were worked out from: its data source's metadata generation and the
 *   revisions of the questions it is built on, directly or not. Those can
 *   change without the question being saved; when either has, the stored
 *   tables are stale (`readsCurrent`) and are worked out again
 *   (`content/reads.ts`). Null for a query that follows none: what it
 *   reads is then its query's alone, and never stale.
 *
 * A query that names only tables is read here, from the query alone. One
 * that follows keys needs the metadata, so it is worked out by
 * `content/reads.ts`, which every writer of a question's query uses.
 */
export interface QuestionReads {
  readTables: { schema: string | null; table: string }[];
  readsBasis: ReadsBasis | null;
  builtOn: string[] | null;
}

/** What the tables a query reads through keys were worked out from. */
export interface ReadsBasis {
  /** The data source's metadata generation; `NOT_WORKED_OUT` before they were worked out at all. */
  generation: number;
  /** The questions read in working them out, directly or not, at the revisions read. */
  questions: { id: string; revision: number }[];
  /**
   * Whether the query resolved: one that does not (a question it is built
   * on is gone, the chain is too deep) reads nothing anyone but an
   * administrator may see, and is worked out again once its basis changes.
   */
  resolved: boolean;
}

/** The generation of tables read not worked out yet: never a data source's (they start at 1). */
export const NOT_WORKED_OUT = 0;

/**
 * What a query names, from the query alone: its tables, the questions it
 * is built on, and, for a query that follows keys, a basis that is never
 * current until its tables are worked out with the metadata.
 */
export function namedReads(query: Query): QuestionReads {
  if (query.type === "native") return { readTables: [], readsBasis: null, builtOn: null };
  const required = requiredMetadata(query);
  return {
    readTables: required.tables.map((ref) => ({ schema: ref.schema, table: ref.table })),
    readsBasis: followsForeignKeys(query)
      ? { generation: NOT_WORKED_OUT, questions: [], resolved: false }
      : null,
    builtOn: required.questions.length > 0 ? required.questions : null,
  };
}

/** A question's columns, as `readsCurrent` reads them. */
export interface ReadsColumns {
  readsBasis: SQL;
  datasourceId: SQL;
}

/**
 * Whether what a key-following question's tables were worked out from is
 * as it was: its data source's metadata generation, and the revision of
 * every question read in working them out. Never null.
 */
function basisHolds(q: ReadsColumns): SQL {
  return sql`coalesce((
    (${q.readsBasis}->>'generation')::int = (
      select g.metadata_generation from data_sources g where g.id = ${q.datasourceId})
    and not exists (
      select 1 from jsonb_to_recordset(${q.readsBasis}->'questions') as b(id uuid, revision int)
      where not exists (select 1 from questions y where y.id = b.id and y.revision = b.revision))),
    false)`;
}

/**
 * The condition that a question's row tells what it reads now: its query
 * follows no key, or it resolved and nothing it was worked out from has
 * changed. Never null.
 */
export function readsCurrent(q: ReadsColumns): SQL {
  return sql`(${q.readsBasis} is null or (
    coalesce((${q.readsBasis}->>'resolved')::boolean, false) and ${basisHolds(q)}))`;
}

/**
 * The condition that a key-following question's tables are to be worked
 * out again: something they were worked out from has changed (or they
 * never were). One that did not resolve waits for its basis to change.
 */
export function readsDue(q: ReadsColumns): SQL {
  return sql`(${q.readsBasis} is not null and not ${basisHolds(q)})`;
}

/** Rows read per statement. */
const BATCH = 1000;

/**
 * Writes what each question's query names where nothing is written yet:
 * rows a migration added the columns to. Run after migrating, before the
 * first request, as `fillSortKeys` is, one statement per thousand rows. A
 * query that follows keys is written with a basis that is never current,
 * so lists hide it from all but its own person until `content/reads.ts`
 * works its tables out with the metadata, queued for every data source
 * that has such questions (`queueDueReads`). A query this release cannot
 * read is left unwritten. Returns how many it wrote.
 */
export async function fillQuestionReads(executor: Executor): Promise<number> {
  let written = 0;
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = rowsOf(
      await executor.execute(sql`
        select id::text as id, query from questions
        where read_tables is null and id > ${after}::uuid
        order by id limit ${BATCH}`),
    );
    if (rows.length === 0) break;
    after = String(rows.at(-1)?.id);
    const ids: string[] = [];
    const tables: string[] = [];
    const bases: (string | null)[] = [];
    const built: (string | null)[] = [];
    for (const row of rows) {
      const query = querySchema.safeParse(row.query);
      if (!query.success) continue;
      const reads = namedReads(query.data);
      ids.push(String(row.id));
      tables.push(JSON.stringify(reads.readTables));
      bases.push(reads.readsBasis === null ? null : JSON.stringify(reads.readsBasis));
      // A uuid[] as its text form, one parameter per batch whatever its size.
      built.push(reads.builtOn === null ? null : `{${reads.builtOn.join(",")}}`);
    }
    if (ids.length === 0) continue;
    await executor.execute(sql`
      update questions set read_tables = r.tables::jsonb, reads_basis = r.basis::jsonb,
        built_on = r.built::uuid[]
      from unnest(${sql.param(ids)}::uuid[], ${sql.param(tables)}::text[],
        ${sql.param(bases)}::text[], ${sql.param(built)}::text[]) as r(id, tables, basis, built)
      where questions.id = r.id`);
    written += ids.length;
  }
  return written;
}
