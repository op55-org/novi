import { QUERY_VERSION } from "@novi/core";
import { type SQL, sql } from "drizzle-orm";
import { MAX_DEPTH, readsCurrent } from "../db/question-reads.ts";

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
 * Every condition lets through at least what the checker allows of the
 * subject's own work, and a list still judges what it reads with the
 * checker, so what a condition lets through that the checker refuses
 * costs reading, never a wrong answer. A question's data is decided on
 * every table its query reads, those reached through foreign keys
 * included (`questions.read_tables`). Where what a row says it reads may
 * be stale (`db/question-reads.ts`, `readsCurrent`), the condition hides
 * the question from everyone but its own person (who made it, or whose
 * own items hold it): to them it is judged after reading, so their own
 * work is never hidden by a stale row, and what anyone else's list reads
 * never depends on what is hidden from them.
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
  // Never null, so a condition that holds `not` of this one decides too.
  const own =
    reach.owner === null
      ? sql`false`
      : sql`${at.personalOwnerId} is not distinct from ${reach.owner}::uuid`;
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
  id: SQL;
  datasourceId: SQL;
  queryType: SQL;
  readTables: SQL;
  readsBasis: SQL;
  builtOn: SQL;
  /** The longest chain of questions under it (`questions.depth`). */
  depth: SQL;
  /** Who made it (`questions.created_by`). */
  createdBy: SQL;
  /** The collection it is in (`questions.collection_id`); null for a dashboard's own. */
  collectionId: SQL;
}

/**
 * What a question reads itself, at the level of `reach`: the tables it
 * reads, each at its own data source (the question's, unless the row
 * names another), or its whole source for SQL.
 *
 * A table without a schema is looked for apart from one with a schema, so
 * that each is a comparison by `=` the database can hash or look up in the
 * unique index on (source, schema, name). As one comparison that takes
 * null for equal to null it can do neither, and a list then reads every
 * table Novi knows again for each question it passes.
 */
function readsAllowed(reach: DataReach, q: QuestionColumns): SQL {
  const table = {
    id: sql`t.id`,
    datasourceId: sql`t.datasource_id`,
    schema: sql`t.schema`,
  };
  const allowed = (inSchema: SQL) => sql`exists (
      select 1 from tables t
      where t.datasource_id = coalesce(r."datasourceId", ${q.datasourceId}) and ${inSchema}
        and t.name = r."table" and t.active and ${tableAllows(reach, table)})`;
  const read = sql`not exists (
    select 1 from jsonb_to_recordset(${q.readTables})
      as r("datasourceId" uuid, "schema" text, "table" text)
    where not (case when r."schema" is null
      then ${allowed(sql`t.schema is null`)}
      else ${allowed(sql`t.schema = r."schema"`)} end))`;
  return sql`(case when ${q.queryType} = 'native' then ${nativeAllows(reach, q.datasourceId)} else ${read} end)`;
}

/** Whether a question's row tells what it reads: written, its depth too, and current. Never null. */
function readsKnown(q: QuestionColumns): SQL {
  return sql`(${q.readTables} is not null and ${q.depth} is not null and ${readsCurrent(q)})`;
}

/**
 * Whether a question is the subject's own work: they made it, or it is in
 * their own items. Never null.
 */
function ownWork(owner: string | null, q: QuestionColumns): SQL {
  if (owner === null) return sql`false`;
  return sql`(${q.createdBy} is not distinct from ${owner}::uuid or exists (
    select 1 from collections oc
    where oc.id = ${q.collectionId} and oc.personal_owner_id = ${owner}::uuid))`;
}

/**
 * Whether this release can read a question's query: its document is of
 * this release's version (`QUERY_VERSION`). One of another version is
 * read by no one here (a list leaves it out for everyone, and a question
 * built on it reads nothing), so a list's statement leaves it out rather
 * than its judge. `query` is the stored document. Never null.
 */
export function queryReadable(query: SQL): SQL {
  return sql`coalesce((${query} ->> 'version') = ${String(QUERY_VERSION)}, false)`;
}

/** How far up a list follows the questions built on one: past it, one is too deep to be read. */
const BUILT_ON_DEPTH = MAX_DEPTH + 1;

/**
 * The questions built, up to `BUILT_ON_DEPTH` steps down, on one the
 * subject may not read, as a list's statement decides it
 * (`builtOnUnreadStatement`): `unread`, built on a question that is gone,
 * is where the subject may not see it, or reads tables they lack the
 * level on, at whichever data source; `uncertain`, built on none of
 * those but on one whose row does not tell what it reads (not written, or
 * stale), which a list hides from all but its own person.
 */
export interface BuiltOnUnread {
  unread: readonly string[];
  uncertain: readonly string[];
}

/**
 * A statement for the questions built on one the subject may not read
 * (`BuiltOnUnread`): at `data`'s level, where `content` decides what they
 * may see. It walks up from each question that is built on another
 * (`built_on` is null for one that is not) through the index on
 * `built_on`, so it costs what the questions built on others cost,
 * whatever else there is. Its answer is a list's for every part
 * (`AccessChecker.questionsBuiltOnUnread`); null when the subject reads
 * every table, so nothing is built on what they may not read. Rows `id`,
 * and `sure`: false for one only `uncertain`.
 */
export function builtOnUnreadStatement(data: DataReach, content: ContentReach): SQL | null {
  if (data.kind === "every" && data.within === null) return null;
  const x: QuestionColumns = {
    id: sql`x.id`,
    datasourceId: sql`x.datasource_id`,
    queryType: sql`x.query_type`,
    readTables: sql`x.read_tables`,
    readsBasis: sql`x.reads_basis`,
    builtOn: sql`x.built_on`,
    depth: sql`x.depth`,
    createdBy: sql`x.created_by`,
    collectionId: sql`x.collection_id`,
  };
  const baseSeen = collectionAllows(content, {
    path: sql`xc.path`,
    personalOwnerId: sql`xc.personal_owner_id`,
  });
  // Unread for anyone: gone, of a version this release cannot read, where the subject may not
  // see it, or reading what they may not, as its row tells when it tells it. One of another
  // data source is read as any other: a question that joins it combines the two.
  const unread = sql`(x.id is null
    or x.datasource_id is null
    or not ${queryReadable(sql`x.query`)}
    or xc.id is null
    or not ${baseSeen}
    or (${readsKnown(x)} and not ${readsAllowed(data, x)}))`;
  return sql`
    with recursive unread(id, sure, depth) as (
      select d.id, ${unread}, 1
      from questions d
        cross join lateral unnest(d.built_on) as b(id)
        left join questions x on x.id = b.id
        left join collections xc on xc.id = coalesce(x.collection_id,
          (select o.collection_id from dashboards o where o.id = x.dashboard_id))
      where d.built_on is not null and (${unread} or not ${readsKnown(x)})
      union
      select d.id, u.sure, u.depth + 1
      from unread u join questions d on d.built_on @> array[u.id]
      where u.depth < ${BUILT_ON_DEPTH}
    )
    select id::text as id, bool_or(sure) as sure from unread group by id`;
}

/**
 * Whether the subject has the level of `data` on what a question reads:
 * every table it reads (its whole source, for SQL), that it is built on
 * none they may not read (`builtOn`, `builtOnUnreadStatement`'s answer),
 * and that it is not built on questions deeper than a run reads
 * (`MAX_DEPTH`). Where the row does not tell what the question reads, or
 * it is built on one whose row does not, it is let through for `owner`'s
 * own work, to be judged after reading, and hidden from everyone else; so
 * is one too deep, whose depth two saves at once may have left out of
 * step until the job of its source puts it right.
 */
export function questionDataAllows(
  data: DataReach,
  builtOn: BuiltOnUnread,
  owner: string | null,
  q: QuestionColumns,
): SQL {
  if (data.kind === "every" && data.within === null) return sql`true`;
  const reachable =
    data.kind === "every"
      ? sql`${q.datasourceId} = any(${uuids(data.within ?? [])})`
      : sql`${q.datasourceId} = any(${uuids(data.reachable)})`;
  const own = ownWork(owner, q);
  // Only a question built on another is looked for among those built on what is not read.
  const builtOnNone = (ids: readonly string[]) =>
    sql`(${q.builtOn} is null or not (${q.id} = any(${uuids(ids)})))`;
  return sql`(case when ${readsKnown(q)} then (
      ${reachable} and ${readsAllowed(data, q)} and ${builtOnNone(builtOn.unread)}
      and (${builtOnNone(builtOn.uncertain)} or ${own})
      and (${q.depth} <= ${MAX_DEPTH} or ${own}))
    else ${own} end)`;
}
