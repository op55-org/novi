import { type Query, querySchema } from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { sql } from "drizzle-orm";
import { type Executor, rowsOf } from "./database.ts";

/**
 * What a question's query names, kept beside it so a list can decide data
 * access in its statement (`access/checker.ts`): the tables a structured
 * query names (its source and its joins' sources) and the saved questions
 * it is built on, as `@novi/query`'s `requiredMetadata` reads them from the
 * query alone. Tables reached through foreign keys need the metadata and
 * are not here; a SQL question names none, since it needs the whole
 * source. Every writer of a question's query writes these with it.
 */
export interface QuestionReads {
  namedTables: { schema: string | null; table: string }[];
  /** Null for a question built on none, so a statement finds those built on others by its index. */
  builtOn: string[] | null;
}

/** What a query names, for its question's row. */
export function questionReads(query: Query): QuestionReads {
  if (query.type === "native") return { namedTables: [], builtOn: null };
  const required = requiredMetadata(query);
  return {
    namedTables: required.tables.map((ref) => ({ schema: ref.schema, table: ref.table })),
    builtOn: required.questions.length > 0 ? required.questions : null,
  };
}

/** Rows read per statement. */
const BATCH = 1000;

/**
 * Writes what each question's query names where it is not written yet:
 * rows a migration added the columns to. Run after migrating, before the
 * first request, as `fillSortKeys` is. A query this release cannot read
 * is left unwritten, and lists decide it after reading, as they always do.
 * Returns how many it wrote.
 */
export async function fillQuestionReads(executor: Executor): Promise<number> {
  let written = 0;
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = rowsOf(
      await executor.execute(sql`
        select id::text as id, query from questions
        where named_tables is null and id > ${after}::uuid
        order by id limit ${BATCH}`),
    );
    if (rows.length === 0) break;
    after = String(rows.at(-1)?.id);
    const ids: string[] = [];
    const tables: string[] = [];
    const built: (string | null)[] = [];
    for (const row of rows) {
      const query = querySchema.safeParse(row.query);
      if (!query.success) continue;
      const reads = questionReads(query.data);
      ids.push(String(row.id));
      tables.push(JSON.stringify(reads.namedTables));
      // A uuid[] as its text form, one parameter per batch whatever its size.
      built.push(reads.builtOn === null ? null : `{${reads.builtOn.join(",")}}`);
    }
    if (ids.length === 0) continue;
    await executor.execute(sql`
      update questions set named_tables = r.tables::jsonb, built_on = r.built::uuid[]
      from unnest(${sql.param(ids)}::uuid[], ${sql.param(tables)}::text[], ${sql.param(built)}::text[])
        as r(id, tables, built)
      where questions.id = r.id`);
    written += ids.length;
  }
  return written;
}
