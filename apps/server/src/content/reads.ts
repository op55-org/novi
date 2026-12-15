import { isNoviError, type Query, querySchema } from "@novi/core";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import {
  depthOutOfStep,
  MAX_DEPTH,
  namedReads,
  type QuestionReads,
  type ReadsBasis,
  readsDue,
  repairDepths,
} from "../db/question-reads.ts";
import { dataSources, questions } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { systemSubject } from "../identity/subject.ts";
import { QueryScope, type StoredQuestion } from "../pipeline/scope.ts";
import { resolveSources } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";

/**
 * Working out every table a question's query reads, those it reaches
 * through foreign keys included, for its row (`db/question-reads.ts`), and
 * working it out again when what it was worked out from changes without
 * the question being saved.
 *
 * - **Written with the query.** Every writer of a question's query asks
 *   `questionReads` first, which resolves a query that follows keys as the
 *   query pipeline does (`pipeline/sources.ts`), as the system: every
 *   question and table is read as it is, the same for whoever saves it.
 *   What it reads through a key depends on its data source's metadata and
 *   on the columns of the questions it is built on, so the basis it was
 *   worked out from is kept with it.
 * - **Stale when its basis changes.** A sync or an administrator's edit
 *   raises the source's metadata generation; a change of a question it is
 *   built on raises that question's revision. A list's statement then
 *   reads the row as not telling what it reads (`readsCurrent`): hidden
 *   from everyone but its own person, never decided on what it said.
 * - **Worked out again by a job** of the source (`READS_JOB`), queued where
 *   the basis changes (`queueReads`, `queueReadsOfDependents`) and, for
 *   anything those missed, by a schedule that looks for rows due
 *   (`queueDueReads`). The job writes a row only at the revision it read,
 *   so a save meanwhile is never written over, and goes over its source
 *   again until a pass finds nothing due.
 */

/** The job that works out again the tables read of one data source's questions that are due. */
export const READS_JOB = "question-reads";

/** The key that keeps one such job of a source waiting or running at a time. */
export const readsKey = (datasourceId: string) => `question-reads:${datasourceId}`;

/** Questions worked out per transaction. */
const BATCH = 200;
/** Passes one run makes over its source while each finds more due. */
const MAX_PASSES = 5;

/** A scope that remembers each question it reads, at the revision read. */
class RecordingScope extends QueryScope {
  read = new Map<string, number>();

  override async stored(id: string): Promise<StoredQuestion | undefined> {
    const stored = await super.stored(id);
    if (stored) this.read.set(stored.row.id, stored.row.revision);
    return stored;
  }
}

/** A scope of the system's over `db`, for working out what queries read. */
const recordingScope = (db: Executor) =>
  new RecordingScope(db, accessFor({ db }, systemSubject("question reads")));

/** The metadata generation of a data source, read before what it is used for. */
async function generationOf(db: Executor, datasourceId: string): Promise<number | null> {
  const [source] = await db
    .select({ generation: dataSources.metadataGeneration })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  return source?.generation ?? null;
}

/**
 * What a query reads, for its question's row: from the query alone, or,
 * for one that follows keys, resolved in `scope` against the metadata at
 * `generation`, read before.
 */
async function workOut(
  scope: RecordingScope,
  engines: Services["engines"] | undefined,
  generation: number | null,
  query: Query,
  questionId: string | undefined,
): Promise<QuestionReads> {
  const named = namedReads(query);
  if (named.readsBasis === null || generation === null) return named;
  scope.read = new Map();
  let basis: ReadsBasis;
  const keyOf = (ref: QuestionReads["readTables"][number]) =>
    JSON.stringify([ref.datasourceId ?? null, ref.schema, ref.table]);
  const tables = new Map(named.readTables.map((ref) => [keyOf(ref), ref]));
  try {
    const graph = await resolveSources(scope, query, {
      rootQuestionId: questionId,
      rootScope: "all",
      resolve: ({ engine }) => ({ keyTypes: engines?.get(engine)?.dialect?.keyTypes }),
      trash: "read",
    });
    for (const ref of graph.root.reads.tables) {
      const table =
        ref.datasourceId === query.datasourceId
          ? { schema: ref.schema, table: ref.table }
          : { datasourceId: ref.datasourceId, schema: ref.schema, table: ref.table };
      tables.set(keyOf(table), table);
    }
    basis = { generation, questions: recorded(scope), resolved: true };
  } catch (error) {
    if (!isNoviError(error)) throw error;
    basis = { generation, questions: recorded(scope), resolved: false };
  }
  return { readTables: [...tables.values()], readsBasis: basis, builtOn: named.builtOn };
}

const recorded = (scope: RecordingScope) =>
  [...scope.read].map(([id, revision]) => ({ id, revision }));

/**
 * Every table a query reads, for the row of question `questionId` (to be,
 * for one not made yet): its source, its joins, and what it reaches
 * through keys. Asked before the write's transaction, as a query is
 * authorized; a change of what it was worked out from meanwhile leaves the
 * row due (`queueReadsIfDue`).
 */
export async function questionReads(
  db: Executor,
  query: Query,
  questionId: string | undefined,
  engines?: Services["engines"],
): Promise<QuestionReads> {
  const named = namedReads(query);
  if (named.readsBasis === null) return named;
  const generation = await generationOf(db, query.datasourceId);
  return workOut(recordingScope(db), engines, generation, query, questionId);
}

/** Queues the job that works out again the tables read of a data source's questions that are due. */
export async function queueReads(
  services: Pick<Services, "jobs">,
  executor: Executor,
  datasourceId: string,
): Promise<void> {
  await services.jobs.enqueue(executor, {
    kind: READS_JOB,
    payload: { datasourceId },
    dedupeKey: readsKey(datasourceId),
  });
}

const dueOf = (alias: string) =>
  readsDue({
    readsBasis: sql.raw(`${alias}.reads_basis`),
    datasourceId: sql.raw(`${alias}.datasource_id`),
  });

/**
 * Queues the job of a question's source when its row, just written in
 * `tx`, is already due: something it was worked out from changed between
 * working it out and writing it.
 */
export async function queueReadsIfDue(
  services: Pick<Services, "jobs">,
  tx: Executor,
  questionId: string,
): Promise<void> {
  const [row] = rowsOf(
    await tx.execute(sql`
      select q.datasource_id::text as datasource_id from questions q
      where q.id = ${questionId}::uuid and q.datasource_id is not null and ${dueOf("q")}`),
  );
  if (row) await queueReads(services, tx, String(row.datasource_id));
}

/** How far up a change of a question is followed to those built on it: past it, one is too deep to read. */
const DEPENDENTS_DEPTH = MAX_DEPTH + 1;

/**
 * Queues the job of each data source with a question that follows keys and
 * is built on `questionId`, directly or not: its revision just changed in
 * `tx`, so what they read through its columns is to be worked out again.
 */
export async function queueReadsOfDependents(
  services: Pick<Services, "jobs">,
  tx: Executor,
  questionId: string,
): Promise<void> {
  const rows = rowsOf(
    await tx.execute(sql`
      with recursive up(id, depth) as (
        select d.id, 1 from questions d where d.built_on @> array[${questionId}::uuid]
        union
        select d.id, u.depth + 1 from up u join questions d on d.built_on @> array[u.id]
        where u.depth < ${DEPENDENTS_DEPTH}
      )
      select distinct q.datasource_id::text as datasource_id
      from up join questions q on q.id = up.id
      where q.reads_basis is not null and q.datasource_id is not null`),
  );
  for (const row of rows) await queueReads(services, tx, String(row.datasource_id));
}

/**
 * Queues the job of every data source with a question that is due: what a
 * change queued nothing for (one made where no job could be queued, or
 * while its source's job was already running past it), what a migration
 * left to work out, and a depth two saves at once left out of step.
 */
export async function queueDueReads(services: Pick<Services, "db" | "jobs">): Promise<void> {
  const rows = rowsOf(
    await services.db.execute(sql`
      select distinct q.datasource_id::text as datasource_id from questions q
      where q.datasource_id is not null and (
        (q.reads_basis is not null and ${dueOf("q")})
        or (q.built_on is not null and ${depthOutOfStep({ depth: sql`q.depth`, builtOn: sql`q.built_on`, readTables: sql`q.read_tables` })}))`),
  );
  for (const row of rows) await queueReads(services, services.db, String(row.datasource_id));
}

/**
 * Works out again the tables read of a data source's questions that are
 * due, a batch per transaction, each written only at the revision read.
 * Goes over the source again while a pass leaves some due (a save or a
 * change of metadata meanwhile), up to `MAX_PASSES`. Puts right first any
 * depth of the source out of step (`repairDepths`). Returns how many rows'
 * tables read it wrote.
 */
export async function refreshQuestionReads(
  services: Pick<Services, "db" | "logger"> & Partial<Pick<Services, "engines">>,
  datasourceId: string,
  signal?: AbortSignal,
): Promise<number> {
  await repairDepths(services.db, datasourceId);
  let written = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let after = "00000000-0000-0000-0000-000000000000";
    let left = 0;
    for (;;) {
      if (signal?.aborted) return written;
      const outcome = await transaction(services.db, async (tx) => {
        const generation = await generationOf(tx, datasourceId);
        const rows = await tx
          .select({
            id: questions.id,
            query: sql<unknown>`${questions.query}`,
            revision: questions.revision,
          })
          .from(questions)
          .where(
            and(
              eq(questions.datasourceId, datasourceId),
              gt(questions.id, after),
              readsDue({
                readsBasis: sql`${questions.readsBasis}`,
                datasourceId: sql`${questions.datasourceId}`,
              }),
            ),
          )
          .orderBy(asc(questions.id))
          .limit(BATCH);
        const scope = recordingScope(tx);
        let wrote = 0;
        let saved = 0;
        for (const row of rows) {
          const query = querySchema.safeParse(row.query);
          if (!query.success) continue;
          const reads = await workOut(scope, services.engines, generation, query.data, row.id);
          const updated = await tx
            .update(questions)
            .set({ readTables: reads.readTables, readsBasis: reads.readsBasis })
            .where(and(eq(questions.id, row.id), eq(questions.revision, row.revision)))
            .returning({ id: questions.id });
          if (updated.length > 0) wrote++;
          else saved++;
        }
        return { last: rows.at(-1)?.id ?? null, read: rows.length, wrote, saved };
      });
      written += outcome.wrote;
      // A row saved meanwhile is left for the next pass to read again.
      left += outcome.saved;
      if (outcome.last === null || outcome.read < BATCH) break;
      after = outcome.last;
    }
    if (left === 0 && !(await anyDue(services.db, datasourceId))) return written;
  }
  services.logger.warn("Questions' tables read were still due after several passes.", {
    datasourceId,
  });
  return written;
}

/** Whether any question of a source that resolved, or never was worked out, is due. */
async function anyDue(db: Executor, datasourceId: string): Promise<boolean> {
  const [row] = rowsOf(
    await db.execute(sql`
      select exists (select 1 from questions q
        where q.datasource_id = ${datasourceId}::uuid and ${dueOf("q")}) as due`),
  );
  return row?.due === true;
}
