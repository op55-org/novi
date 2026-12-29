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
 *   the query pipeline resolves them, each at its own data source (a join
 *   of another data source names it); none for SQL, which needs the whole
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
  /** A table of another data source than the question's names it; one of its own does not. */
  readTables: { datasourceId?: string; schema: string | null; table: string }[];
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
const NOT_WORKED_OUT = 0;

/**
 * How deep questions built on questions may go: the longest chain of saved
 * questions under one (`questions.depth`). A run refuses a deeper one
 * (`pipeline/sources.ts`), and so does a list's statement
 * (`access/statements.ts`), which reads the depth kept here.
 */
export const MAX_DEPTH = 8;

/** The depth kept for a chain deeper than `MAX_DEPTH`, or a cycle: what is past it is not told apart. */
const DEPTH_CAP = MAX_DEPTH + 1;

/**
 * What a query names, from the query alone: its tables, the questions it
 * is built on, and, for a query that follows keys, a basis that is never
 * current until its tables are worked out with the metadata.
 */
export function namedReads(query: Query): QuestionReads {
  if (query.type === "native") return { readTables: [], readsBasis: null, builtOn: null };
  const required = requiredMetadata(query);
  return {
    readTables: [
      ...required.tables.map((ref) => ({ schema: ref.schema, table: ref.table })),
      ...required.sources.flatMap((source) =>
        source.tables.map((ref) => ({
          datasourceId: source.datasourceId,
          schema: ref.schema,
          table: ref.table,
        })),
      ),
    ],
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

/**
 * The depth of each question in `roots` (a statement returning `id`), as
 * its rows say now: the longest chain under it through `built_on`, walked
 * down without the depths kept, so it is right whatever they hold. A
 * question gone counts as one in the chain, as one built on none.
 *
 * The roots are given as a list: PostgreSQL then plans for the few they
 * mostly are. For a statement it plans for as many as there are questions,
 * and gives the walk's table of rows seen as much memory as it allows.
 */
function workedOutDepths(roots: SQL): SQL {
  return sql`
    with recursive down(root, id, n) as (
      select r.id, b.id, 1
      from questions r cross join lateral unnest(r.built_on) as b(id)
      where r.id = any(array(${roots}))
      union
      select d.root, b.id, d.n + 1
      from down d join questions q on q.id = d.id cross join lateral unnest(q.built_on) as b(id)
      where d.n < ${DEPTH_CAP}
    )
    select r.id, coalesce(max(d.n), 0) as depth
    from questions r left join down d on d.root = r.id
    where r.id = any(array(${roots}))
    group by r.id`;
}

/**
 * Writes the depth of a question whose query was just written in `tx`,
 * and of every question built on it, directly or not, as far as a change
 * can move one's depth (a question more than `DEPTH_CAP` above it is past
 * the cap before and after). What a save meanwhile on another server
 * leaves out of step is put right by the job of the source
 * (`repairDepths`).
 */
export async function writeDepths(tx: Executor, questionId: string): Promise<void> {
  const above = sql`
    with recursive up(id, n) as (
      select ${questionId}::uuid, 0
      union
      select d.id, u.n + 1 from up u join questions d on d.built_on @> array[u.id]
      where u.n < ${DEPTH_CAP}
    )
    select id from up`;
  await tx.execute(sql`
    update questions q set depth = w.depth
    from (${workedOutDepths(above)}) as w
    where q.id = w.id and q.depth is distinct from w.depth`);
}

/**
 * The depth a question's row should hold, from the depths kept of those it
 * is built on: one more than the deepest, at most `DEPTH_CAP`; 0 for one
 * built on none. Every row holding it is every depth right. Never null.
 */
function depthFromBelow(q: { builtOn: SQL }): SQL {
  // `least` passes over a null, so the cap is taken after one built on none is given 0.
  return sql`least(${DEPTH_CAP}, coalesce((
    select 1 + max(coalesce(x.depth, 0))
    from unnest(${q.builtOn}) as b(id) left join questions x on x.id = b.id), 0))`;
}

/**
 * The condition that a question's depth is out of step with those it is
 * built on, as two saves at once on different servers can leave it (each
 * working out its own depths without the other's change). Never null.
 */
export function depthOutOfStep(q: { depth: SQL; builtOn: SQL; readTables: SQL }): SQL {
  return sql`(${q.readTables} is not null and ${q.depth} is distinct from ${depthFromBelow(q)})`;
}

/**
 * Puts right the depths of a data source's questions that are out of step,
 * a level a pass, until none is. Returns how many rows it wrote.
 */
export async function repairDepths(executor: Executor, datasourceId: string): Promise<number> {
  let written = 0;
  // Each pass sets a level right from the one below it; the depths go no further than the cap.
  for (let pass = 0; pass <= DEPTH_CAP + 1; pass++) {
    const rows = rowsOf(
      await executor.execute(sql`
        update questions q set depth = ${depthFromBelow({ builtOn: sql`q.built_on` })}
        where q.datasource_id = ${datasourceId}::uuid
          and ${depthOutOfStep({ depth: sql`q.depth`, builtOn: sql`q.built_on`, readTables: sql`q.read_tables` })}
        returning q.id`),
    );
    if (rows.length === 0) return written;
    written += rows.length;
  }
  return written;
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

/**
 * Writes the depth of every question whose reads are written and whose
 * depth is not: rows a migration added the column to. Run after
 * `fillQuestionReads`, before the first request, a thousand rows a
 * statement. Returns how many it wrote.
 */
export async function fillQuestionDepths(executor: Executor): Promise<number> {
  let written = 0;
  // Each statement writes every root it takes, so the next takes the next thousand.
  const roots = sql`select id from questions
    where depth is null and read_tables is not null order by id limit ${BATCH}`;
  for (;;) {
    const rows = rowsOf(
      await executor.execute(sql`
        update questions q set depth = w.depth
        from (${workedOutDepths(roots)}) as w
        where q.id = w.id
        returning q.id`),
    );
    if (rows.length === 0) return written;
    written += rows.length;
  }
}
