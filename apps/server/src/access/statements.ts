import { type SQL, sql } from "drizzle-orm";

/**
 * The access module's decisions as conditions a list's statement holds, so
 * that what a person may not see is never read as a candidate
 * (`db/pages.ts`): a part then holds, and stops after, only what they may
 * see. The rules stay the module's: the checker decides, with `core`'s
 * functions, each collection that carries a grant of the person's groups
 * and each data source, schema, and table their data grants name
 * (`AccessChecker.contentReach`, `dataReach`), and these conditions only
 * look those decisions up. `test/statement-access.test.ts` holds them
 * equal to the checker's own decisions over generated trees and grants.
 *
 * Every condition lets through at least what the checker allows; a list
 * still judges what it reads with the checker, so what a condition cannot
 * decide from a row (a table reached through a foreign key, a question
 * whose query this release cannot read) costs reading, never a wrong
 * answer.
 */

/**
 * What decides, for one subject and one level, which collections they
 * have it on: a collection's level is that of the nearest collection on its
 * path (itself included) that carries a grant of their groups, as `core`'s
 * `resolveContentLevel` decides per group; a personal collection is its
 * owner's; and an agent is held to its collections.
 */
export type ContentReach =
  | { kind: "none" }
  | {
      kind: "some";
      /** Every collection whose path reaches the top of a tree: administrators. */
      every: boolean;
      /** The person whose own tree they have it on; null for none. */
      owner: string | null;
      /** Collections carrying a grant of their groups. */
      granted: readonly string[];
      /** Those of `granted` on which they have it. */
      allowed: readonly string[];
      /** An agent's collections, one of which must be on the path; null for every one. */
      within: readonly string[] | null;
    };

/** A collection's columns, as a condition reads them. */
export interface CollectionColumns {
  /** Its stored path (`collections.path`), from the top of its tree down to it. */
  path: SQL;
  /** Whose personal tree it is in (`collections.personal_owner_id`). */
  personalOwnerId: SQL;
}

const uuids = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;

/** Whether the subject has the level `reach` was made for on a collection. */
export function collectionAllows(reach: ContentReach, at: CollectionColumns): SQL {
  if (reach.kind === "none") return sql`false`;
  const whole = sql`cardinality(${at.path}) > 0`;
  const within = reach.within === null ? sql`true` : sql`${at.path} && ${uuids(reach.within)}`;
  if (reach.every) return sql`(${whole} and ${within})`;
  const own = reach.owner === null ? sql`false` : sql`${at.personalOwnerId} = ${reach.owner}::uuid`;
  // The nearest collection on the path that carries a grant of theirs decides.
  const shared =
    reach.granted.length === 0
      ? sql`false`
      : sql`(${at.personalOwnerId} is null and coalesce((
          select p.id = any(${uuids(reach.allowed)})
          from unnest(${at.path}) with ordinality as p(id, n)
          where p.id = any(${uuids(reach.granted)})
          order by p.n desc limit 1), false))`;
  return sql`(${whole} and (${own} or ${shared}) and ${within})`;
}

/**
 * What decides, for one subject and one data level, which tables they have
 * it on and which data sources they may read SQL of, as `core`'s
 * `resolveTableAccess` and `resolveSourceAccess` decide: a table follows
 * its own grants, else its schema's, else its source's, each group's most
 * specific one, the highest across groups.
 */
export type DataReach =
  | { kind: "every"; within: readonly string[] | null }
  | {
      kind: "some";
      /** Data sources where any grant of theirs gives more than `none`. */
      reachable: readonly string[];
      /** Tables with a grant of theirs, by whether they have the level. */
      tablesAllowed: readonly string[];
      tablesRefused: readonly string[];
      /** Schemas a grant of theirs names, as `<data source id>/<schema>`, likewise. */
      schemasAllowed: readonly string[];
      schemasRefused: readonly string[];
      /** Data sources whose own grants give the level to every other table. */
      sourcesAllowed: readonly string[];
      /** Data sources whose SQL questions they have the level on: the whole source (and SQL, for `query`). */
      native: readonly string[];
    };

/** A table's columns, as a condition reads them. */
export interface TableColumns {
  id: SQL;
  datasourceId: SQL;
  schema: SQL;
}

/** Whether the subject has the level `reach` was made for on a table. */
export function tableAllows(reach: DataReach, t: TableColumns): SQL {
  if (reach.kind === "every") {
    return reach.within === null ? sql`true` : sql`${t.datasourceId} = any(${uuids(reach.within)})`;
  }
  const schemaKey = sql`(${t.datasourceId}::text || '/' || ${t.schema})`;
  return sql`(case
    when ${t.id} = any(${uuids(reach.tablesAllowed)}) then true
    when ${t.id} = any(${uuids(reach.tablesRefused)}) then false
    when ${t.schema} is not null and ${schemaKey} = any(${texts(reach.schemasAllowed)}) then true
    when ${t.schema} is not null and ${schemaKey} = any(${texts(reach.schemasRefused)}) then false
    else ${t.datasourceId} = any(${uuids(reach.sourcesAllowed)}) end)`;
}

/** Whether a SQL question's source gives the subject the level `reach` was made for. */
function nativeAllows(reach: DataReach, datasourceId: SQL): SQL {
  if (reach.kind === "every") {
    return reach.within === null ? sql`true` : sql`${datasourceId} = any(${uuids(reach.within)})`;
  }
  return sql`${datasourceId} = any(${uuids(reach.native)})`;
}

/** A question's columns, as a condition reads them. */
export interface QuestionColumns {
  datasourceId: SQL;
  queryType: SQL;
  namedTables: SQL;
  builtOn: SQL;
}

/** What a question reads itself, at the level of `reach`: its named tables, or its whole source for SQL. */
function readsAllowed(reach: DataReach, q: QuestionColumns): SQL {
  const named = sql`not exists (
    select 1 from jsonb_to_recordset(${q.namedTables}) as r("schema" text, "table" text)
    where not exists (
      select 1 from tables t
      where t.datasource_id = ${q.datasourceId} and t.active
        and t.schema is not distinct from r."schema" and t.name = r."table"
        and ${tableAllows(reach, { id: sql`t.id`, datasourceId: sql`t.datasource_id`, schema: sql`t.schema` })}))`;
  return sql`(case when ${q.queryType} = 'native' then ${nativeAllows(reach, q.datasourceId)} else ${named} end)`;
}

/** How deep a list follows the questions one is built on; deeper ones are judged after reading. */
const BUILT_ON_DEPTH = 9;

/**
 * Whether the subject has the level of `data` on what a question reads, as
 * far as its row tells: the tables it names (or its whole source, for
 * SQL), and the same of each question it is built on, at any depth, each
 * of which they must also see where it is (`view`, as `content` decides)
 * and which must be of the same source. A question whose reads are not
 * written yet is let through, to be judged after reading.
 */
export function questionDataAllows(
  data: DataReach,
  content: ContentReach,
  q: QuestionColumns,
): SQL {
  if (data.kind === "every" && data.within === null) return sql`true`;
  const reachable =
    data.kind === "every"
      ? sql`${q.datasourceId} = any(${uuids(data.within ?? [])})`
      : sql`${q.datasourceId} = any(${uuids(data.reachable)})`;
  const x: QuestionColumns = {
    datasourceId: sql`x.datasource_id`,
    queryType: sql`x.query_type`,
    namedTables: sql`x.named_tables`,
    builtOn: sql`x.built_on`,
  };
  const baseSeen = collectionAllows(content, {
    path: sql`xc.path`,
    personalOwnerId: sql`xc.personal_owner_id`,
  });
  const bases = sql`not exists (
    with recursive chain(id, depth) as (
      select b.id, 1 from unnest(${q.builtOn}) as b(id)
      union
      select b.id, c.depth + 1 from chain c
        join questions x on x.id = c.id
        cross join lateral unnest(coalesce(x.built_on, '{}'::uuid[])) as b(id)
        where c.depth < ${BUILT_ON_DEPTH}
    )
    select 1 from chain c
      left join questions x on x.id = c.id
      left join collections xc on xc.id = coalesce(x.collection_id,
        (select d.collection_id from dashboards d where d.id = x.dashboard_id))
    where x.id is null
      or x.datasource_id is distinct from ${q.datasourceId}
      or xc.id is null
      or not ${baseSeen}
      or (x.named_tables is not null and not ${readsAllowed(data, x)}))`;
  return sql`(${q.namedTables} is null or (
    ${reachable} and ${readsAllowed(data, q)}
    and (${q.builtOn} is null or cardinality(${q.builtOn}) = 0 or ${bases})))`;
}
