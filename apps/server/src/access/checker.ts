import { isDeepStrictEqual } from "node:util";
import {
  AUDIENCE_NAMES,
  type CollectionAudience,
  type ContentGrant,
  ContentGrantIndex,
  type ContentLevel,
  compareSortKeys,
  type DataGrant,
  type DataLevel,
  dataLevels,
  EVERYONE_GROUP_ID,
  groupsThatCanSee,
  NoviError,
  nameSortKey,
  type ParameterValues,
  resolveContentLevel,
  resolveSourceAccess,
  resolveTableAccess,
  type SourceAccess,
  type TableAccess,
  type TableMetadata,
  walkExpr,
} from "@novi/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { rowsOf } from "../db/database.ts";
import {
  collections,
  contentGrants,
  dashboards,
  dataGrants,
  groups,
  memberships,
  tables,
  users,
} from "../db/schema.ts";
import type { Invocation } from "../identity/invocation.ts";
import { isAdministrator, loadUserSubject, type Subject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import {
  type BuiltOnUnread,
  builtOnUnreadStatement,
  type ContentReach,
  type DataReach,
} from "./statements.ts";

/**
 * The access module: the one place that decides what a subject may do.
 * Routes and services ask it; they never look at groups or grants
 * themselves. Decisions use `core`'s rules (`resolveContentLevel`,
 * `resolveTableAccess`, `resolveSourceAccess`), so the server and the admin
 * screens cannot disagree. Administrators and the system pass everything.
 *
 * A checker belongs to one subject and one request: it loads each grant
 * table once and remembers collection paths it has walked. So a decision
 * can rest on grants read before the thing it is about: a list and a
 * dashboard therefore end by asking whether all of it still stands
 * (`steady.ts`, `stands`), and begin again when it does not.
 *
 * **Agents.** For an agent (a subject with an invocation) every decision is
 * first made as for its person, administrators included, and then narrowed
 * by what the person allowed the agent (`#narrow*`): its scopes, and the
 * data sources and collections it is limited to. A narrowing never widens,
 * and what it cannot decide is `none`. `isAdmin`, which callers use to pass
 * everything, is false for an agent, so every shortcut goes through here.
 *
 * An agent writes (`edit`) only with `content:publish`, and only inside the
 * collections its token is limited to or, with no such limit, inside the
 * person's own collection: everywhere else the person may edit, it may
 * view. Since every change decides its level inside its own transaction,
 * under the collection tree's lock, so does every change an agent makes,
 * and no tool has its own rule to forget. And an agent changes nothing it
 * may not see (`changesOnlyWhatItSees`).
 */

/** Who can open what is in a collection, every group of them (`AccessChecker.openers`). */
export type Openers =
  | { kind: "personal" }
  | { kind: "everyone" }
  | { kind: "groups"; groupIds: readonly string[] };

/** A collection's place in its tree. */
export interface CollectionNode {
  id: string;
  parentId: string | null;
  ownerId: string | null;
  name: string;
  archivedAt: Date | null;
}

/** Where a question lives, which decides who may see and change it. */
export interface QuestionPlace {
  collectionId: string | null;
  dashboardId: string | null;
}

/** A data grant row as `core`'s rules read it. */
export function toDataGrant(row: Omit<typeof dataGrants.$inferSelect, "id">): DataGrant {
  return {
    groupId: row.groupId,
    datasourceId: row.datasourceId,
    scope:
      row.scope === "source"
        ? { kind: "source" }
        : row.scope === "schema"
          ? { kind: "schema", schema: row.schema ?? "" }
          : { kind: "table", tableId: row.tableId ?? "" },
    level: row.level,
    ...(row.native ? { native: true } : {}),
    ...(row.rowPolicy ? { rowPolicy: row.rowPolicy } : {}),
  };
}

/**
 * Loads collections and all their ancestors, nearest first, in one query.
 * Returns every node met, by id. Given `grants`, the same query adds every
 * group's content grants on them.
 */
export async function loadCollectionNodes(
  executor: Executor,
  ids: readonly string[],
  grants?: ContentGrant[],
): Promise<Map<string, CollectionNode>> {
  const nodes = new Map<string, CollectionNode>();
  if (ids.length === 0) return nodes;
  const result = await executor.execute(sql`
    with recursive tree as (
      select id, parent_id, owner_id, name, archived_at from collections
        where ${inIds(sql`id`, [...new Set(ids)])}
      union
      select c.id, c.parent_id, c.owner_id, c.name, c.archived_at
        from collections c join tree t on c.id = t.parent_id
    )
    ${
      grants
        ? sql`select t.*, g.group_id, g.level from tree t
            left join content_grants g on g.collection_id = t.id`
        : sql`select id, parent_id, owner_id, name, archived_at from tree`
    }`);
  for (const row of rowsOf(result)) {
    if (grants && row.group_id !== null) {
      const { id, group_id: groupId, level } = row;
      grants.push({
        groupId: String(groupId),
        collectionId: String(id),
        level: level as ContentGrant["level"],
      });
    }
    const archived = row.archived_at;
    nodes.set(String(row.id), {
      id: String(row.id),
      parentId: row.parent_id === null ? null : String(row.parent_id),
      ownerId: row.owner_id === null ? null : String(row.owner_id),
      name: String(row.name),
      archivedAt:
        archived === null || archived === undefined
          ? null
          : archived instanceof Date
            ? archived
            : new Date(String(archived)),
    });
  }
  return nodes;
}

/**
 * The collections from one up to the top of its tree, nearest first. The
 * walk stops at a collection it has met already, so a cycle ends it; see
 * `isWholePath`.
 */
export function pathOf(nodes: ReadonlyMap<string, CollectionNode>, id: string): CollectionNode[] {
  const path: CollectionNode[] = [];
  const seen = new Set<string>();
  for (
    let node = nodes.get(id);
    node && !seen.has(node.id);
    node = node.parentId ? nodes.get(node.parentId) : undefined
  ) {
    seen.add(node.id);
    path.push(node);
  }
  return path;
}

/**
 * Whether a path reaches the top of its tree (the root, or a personal
 * collection): it ends at a collection with no parent. A path that runs
 * into a cycle or a parent that is not there cannot be decided, and every
 * decision on it refuses.
 */
export function isWholePath(path: readonly CollectionNode[]): boolean {
  return path.length > 0 && path.at(-1)?.parentId === null;
}

/** Where a checker reads grants and collections: the database, or a transaction. */
export interface CheckerServices {
  db: Executor;
}

/** How a checker decides beyond its subject. */
export interface CheckerOptions {
  /**
   * Judges an agent's draft as its person will save it: within the
   * token's data sources and collections, but writing wherever the person
   * may, and changing what the agent may not see. See `draftingChecker`.
   */
  drafting?: boolean;
}

/** One fact decisions rest on, as text that two readings of it are compared by. */
const fact = (...parts: unknown[]): string => JSON.stringify(parts);

const memberFact = (groupId: string | null) => fact("member", groupId);
const contentFact = (grant: ContentGrant) =>
  fact("content", grant.groupId, grant.collectionId, grant.level);
const dataFact = (grant: DataGrant) =>
  fact(
    "data",
    grant.groupId,
    grant.datasourceId,
    grant.scope.kind,
    grant.scope.kind === "schema" ? grant.scope.schema : null,
    grant.scope.kind === "table" ? grant.scope.tableId : null,
    grant.level,
    grant.native === true,
    grant.rowPolicy ?? null,
  );
const factsOf = (grants: readonly DataGrant[]) => grants.map(dataFact).sort();
const placeFact = (
  node: Pick<CollectionNode, "id" | "parentId" | "ownerId"> & { trashed: boolean },
) => fact("place", node.id, node.parentId, node.ownerId, node.trashed);

const nodeFact = (node: CollectionNode) =>
  placeFact({ ...node, trashed: node.archivedAt !== null });

/** A row of the statement that reads the facts again (`AccessChecker.stands`), as the fact it says. */
function factRead(row: Record<string, unknown>): string {
  const id = (value: unknown) => (value === null || value === undefined ? null : String(value));
  const more = (row.e ?? {}) as Record<string, unknown>;
  const [a, b, c] = [id(row.a), id(row.b), id(row.c)];
  switch (row.fact) {
    case "content":
      return contentFact({
        groupId: a ?? "",
        collectionId: b ?? "",
        level: row.d as ContentGrant["level"],
      });
    case "data":
      return dataFact(
        toDataGrant({
          groupId: a ?? "",
          datasourceId: b ?? "",
          tableId: c,
          level: row.d as DataGrant["level"],
          scope: more.scope as DataGrant["scope"]["kind"],
          schema: more.schema as string | null,
          native: more.native === true,
          // Read as the column reads it, so that the same policy is the same text.
          rowPolicy:
            row.f === null || row.f === undefined
              ? null
              : (dataGrants.rowPolicy.mapFromDriverValue(
                  row.f,
                ) as (typeof dataGrants.$inferSelect)["rowPolicy"]),
        }),
      );
    case "place":
      return placeFact({
        id: a ?? "",
        parentId: b,
        ownerId: c,
        trashed: more.trashed === true,
      });
    default:
      return memberFact(a);
  }
}

export class AccessChecker {
  #subject: Subject;
  readonly #services: CheckerServices;
  readonly #drafting: boolean;
  #contentGrants: Promise<ContentGrant[]> | undefined;
  readonly #dataGrants = new Map<string, Promise<DataGrant[]>>();
  /** The grants of the subject's groups on every data source, once they were read at once. */
  #everyDataGrant: readonly DataGrant[] | undefined;
  readonly #nodes = new Map<string, CollectionNode>();
  /** Whether two readings of one thing already differed, so that no later one can make them agree. */
  #moved = false;
  readonly #namedTables = new Map<string, Promise<TableAccess>>();
  readonly #contentReach = new Map<string, Promise<ContentReach>>();
  readonly #dataReach = new Map<string, Promise<DataReach>>();
  readonly #builtOnUnread = new Map<string, Promise<BuiltOnUnread>>();

  constructor(services: CheckerServices, subject: Subject, options: CheckerOptions = {}) {
    this.#services = services;
    this.#subject = subject;
    this.#drafting = options.drafting === true;
  }

  get subject(): Subject {
    return this.#subject;
  }

  /**
   * Whether everything decided here still stands: the person is active and
   * in the same groups, those groups' grants on collections and on the data
   * asked about are the same, and so are the places of the collections
   * walked. One statement reads all of it again, so it is as of one moment,
   * after every row the decisions let out. False says that an answer may
   * mix two states of access that never were together.
   */
  async stands(): Promise<boolean> {
    const subject = this.#subject;
    if (subject.type !== "user") return true;
    if (this.#moved) return false;
    const groupIds = [...this.#groupIds];
    const held = new Set(
      [null, ...groupIds.filter((id) => id !== EVERYONE_GROUP_ID)].map(memberFact),
    );
    const reads = [
      sql`select 'member' as fact, null::uuid as a, null::uuid as b, null::uuid as c,
            null::text as d, null::jsonb as e, null::jsonb as f
          from ${users} where ${users.id} = ${subject.userId}::uuid and ${users.active}`,
      sql`select 'member', ${memberships.groupId}, null, null, null, null, null
          from ${memberships} where ${memberships.userId} = ${subject.userId}::uuid`,
    ];
    if (this.#contentGrants && groupIds.length > 0) {
      for (const grant of await this.#contentGrants) held.add(contentFact(grant));
      reads.push(sql`select 'content', ${contentGrants.groupId}, ${contentGrants.collectionId},
            null, ${contentGrants.level}, null, null
          from ${contentGrants} where ${inIds(contentGrants.groupId, groupIds)}`);
    }
    const every = this.#everyDataGrant;
    if ((every || this.#dataGrants.size > 0) && groupIds.length > 0) {
      const read = every ?? (await Promise.all(this.#dataGrants.values())).flat();
      for (const grant of read) held.add(dataFact(grant));
      const where = and(
        inIds(dataGrants.groupId, groupIds),
        every ? undefined : inIds(dataGrants.datasourceId, [...this.#dataGrants.keys()]),
      );
      reads.push(sql`select 'data', ${dataGrants.groupId}, ${dataGrants.datasourceId},
            ${dataGrants.tableId}, ${dataGrants.level},
            jsonb_build_object('scope', ${dataGrants.scope}, 'schema', ${dataGrants.schema},
              'native', ${dataGrants.native}),
            ${dataGrants.rowPolicy}
          from ${dataGrants} where ${where}`);
    }
    if (this.#nodes.size > 0) {
      for (const node of this.#nodes.values()) held.add(nodeFact(node));
      reads.push(sql`select 'place', ${collections.id}, ${collections.parentId},
            ${collections.ownerId}, null,
            jsonb_build_object('trashed', ${collections.archivedAt} is not null), null
          from ${collections} where ${inIds(collections.id, [...this.#nodes.keys()])}`);
    }
    const now = new Set(
      rowsOf(await this.#services.db.execute(sql.join(reads, sql` union all `))).map(factRead),
    );
    return now.size === held.size && [...held].every((each) => now.has(each));
  }

  /**
   * Forgets every reading, the person's groups included, so that the same
   * decisions made again are made on access as it is now. Refuses when the
   * person was deactivated meanwhile.
   */
  async startAgain(): Promise<void> {
    const before = this.#subject;
    if (before.type === "user") {
      const now = await loadUserSubject(this.#services.db, before.userId, before.sessionId);
      if (!now) {
        throw new NoviError("unauthenticated", "Sign in to continue. Your session may have ended.");
      }
      // What narrows the person (an agent's token, a link, a report) is as the request came.
      const { groupIds, isAdmin, attributes, personalCollectionId, email, name } = now;
      this.#subject = {
        ...before,
        ...{ groupIds, isAdmin, attributes, personalCollectionId, email, name },
      };
    }
    this.#contentGrants = undefined;
    this.#everyDataGrant = undefined;
    this.#moved = false;
    for (const kept of [
      this.#dataGrants,
      this.#nodes,
      this.#namedTables,
      this.#contentReach,
      this.#dataReach,
      this.#builtOnUnread,
    ]) {
      kept.clear();
    }
  }

  /**
   * Whether a change through this checker must leave alone what the
   * subject may not see (a card's question, the data a question reads)
   * rather than change, replace, or trash it: true for an agent, which
   * acts unseen; false for a person, and for an agent's draft, which its
   * person saves.
   */
  get changesOnlyWhatItSees(): boolean {
    return this.invocation !== null && !this.#drafting;
  }

  /** Administrators and the system pass every check; an agent never does. */
  get isAdmin(): boolean {
    return isAdministrator(this.subject);
  }

  /** The page that narrows data access and eliminates access to collections. */
  get link() {
    return this.subject.type === "user" ? this.subject.link : undefined;
  }

  /** The single item this recipient is reading. */
  get report() {
    return this.subject.type === "user" ? this.subject.report : undefined;
  }

  /** A report may open only its named item. The query scope follows dependencies separately. */
  requireReportItem(kind: "dashboard" | "question", id: string) {
    const target = this.report?.item;
    if (target && (target.kind !== kind || target.id !== id)) throw unseen(kind);
  }

  /** A scheduled run may only start from a saved question the recipient saw on the item. */
  requireReportRun(
    kind: string,
    origin: string,
    questionId?: string,
    dashboardId?: string,
    revision?: number,
    values: ParameterValues = {},
  ) {
    const report = this.report;
    if (!report) return;
    if (
      !isDeepStrictEqual(report.parameters, values) ||
      (kind === "subscription-csv" && !report.csv) ||
      (kind !== "subscription" && kind !== "subscription-csv") ||
      origin !== "saved" ||
      !questionId ||
      (report.item.kind === "question"
        ? dashboardId !== undefined || questionId !== report.item.id
        : dashboardId !== report.item.id) ||
      !report.questions.has(questionId) ||
      (revision !== undefined && report.questions.get(questionId) !== revision)
    )
      throw new NoviError(
        "forbidden",
        "This question is not in the report or changed while it was being read.",
      );
  }

  /** The agent acting for the person, when one is. */
  get invocation(): Invocation | null {
    return this.subject.type === "user" ? this.subject.invocation : null;
  }

  /** Whether the person (or the system) would pass every check, before an agent's narrowing. */
  get #personIsAdmin(): boolean {
    return this.subject.type === "system" || this.subject.isAdmin;
  }

  /**
   * Refuses unless the subject may see rows: every person may (their grants
   * decide which), and an agent only with `data:read`. The pipeline asks
   * before it prepares a statement to run, so no tool and no future path
   * reads rows for an agent without it.
   */
  requireRows(): void {
    const invocation = this.invocation;
    if (invocation && !invocation.scopes.has("data:read")) {
      throw new NoviError(
        "forbidden",
        "This token may not read data. Its owner can make one with the scope to read data.",
      );
    }
  }

  /**
   * A content level as the agent may use it: within its collections, and
   * `edit` only where it may write (`#writesIn`), `view` elsewhere.
   */
  #narrowContent(level: ContentLevel, path: readonly CollectionNode[]): ContentLevel {
    const invocation = this.invocation;
    if (this.link) return "none";
    if (this.report) return level === "edit" ? "view" : level;
    if (!invocation) return level;
    if (!invocation.scopes.has("content:read")) return "none";
    const limit = invocation.collectionIds;
    if (limit !== null && !path.some((node) => limit.has(node.id))) return "none";
    const cap: ContentLevel = this.#writesIn(invocation, path) ? "edit" : "view";
    return contentAllows(cap, level) ? level : cap;
  }

  /**
   * Whether an agent may write in a collection, whose path is whole and
   * inside its collection limit: for a draft, wherever its person may; else
   * only with `content:publish`, and then inside the collections its token
   * is limited to or, with no such limit, inside the person's own
   * collection alone (where the tree's top is theirs).
   */
  #writesIn(invocation: Invocation, path: readonly CollectionNode[]): boolean {
    if (this.#drafting) return true;
    if (!invocation.scopes.has("content:publish")) return false;
    if (invocation.collectionIds !== null) return true;
    const owner = path.at(-1)?.ownerId ?? null;
    return owner !== null && this.subject.type === "user" && owner === this.subject.userId;
  }

  /** Whether the agent may read this data source at all; true for a person. */
  #withinSources(datasourceId: string): boolean {
    if (this.link && !this.link.sources.has(datasourceId)) return false;
    const limit = this.invocation?.dataSourceIds;
    return limit === null || limit === undefined || limit.has(datasourceId);
  }

  get #groupIds(): ReadonlySet<string> {
    return this.subject.type === "user" ? this.subject.groupIds : new Set();
  }

  #loadContentGrants(): Promise<ContentGrant[]> {
    this.#contentGrants ??= (async () => {
      const groupIds = [...this.#groupIds];
      if (groupIds.length === 0) return [];
      return this.#services.db
        .select()
        .from(contentGrants)
        .where(inIds(contentGrants.groupId, groupIds));
    })();
    return this.#contentGrants;
  }

  /**
   * Where these collections are and every group's grants on their paths,
   * for saying who can open one. One statement reads both, each time it is
   * asked: an audience said of a path from before a move and grants from
   * after it would be true of neither.
   */
  async #openTo(
    ids: readonly string[],
  ): Promise<{ nodes: ReadonlyMap<string, CollectionNode>; grants: ContentGrantIndex }> {
    const grants: ContentGrant[] = [];
    const nodes = await loadCollectionNodes(this.#services.db, ids, grants);
    return { nodes, grants: new ContentGrantIndex(grants) };
  }

  /**
   * Who can open what is in each of these collections: its owner for a
   * personal collection; otherwise every group `core`'s rules give `view`
   * there (`groupsThatCanSee`), said as everyone when Everyone is among
   * them. A collection whose path does not reach the top of its tree is
   * open to administrators alone. Only the grants on their paths are read,
   * and all of it is as of one moment (`#openTo`).
   */
  async collectionAudiences(ids: readonly string[]): Promise<Map<string, CollectionAudience>> {
    const { nodes, grants } = await this.#openTo(ids);
    const seeing = new Map<string, string[]>();
    const audiences = new Map<string, CollectionAudience>();
    for (const id of ids) {
      const path = pathOf(nodes, id);
      if (isWholePath(path) && path.at(-1)?.ownerId != null) {
        audiences.set(id, { kind: "personal" });
      } else {
        const can = isWholePath(path)
          ? groupsThatCanSee(
              grants,
              path.map((node) => node.id),
            )
          : [];
        if (can.includes(EVERYONE_GROUP_ID)) audiences.set(id, { kind: "everyone" });
        else seeing.set(id, can);
      }
    }
    const named = [...new Set([...seeing.values()].flat())];
    const names = new Map(
      named.length === 0
        ? []
        : (
            await this.#services.db
              .select({ id: groups.id, name: groups.name })
              .from(groups)
              .where(inIds(groups.id, named))
          ).map((group) => [group.id, group.name]),
    );
    for (const [id, can] of seeing) {
      const listed = can
        .flatMap((groupId) => {
          const name = names.get(groupId);
          return name === undefined ? [] : [{ id: groupId, name }];
        })
        .sort(
          (a, b) =>
            compareSortKeys(nameSortKey(a.name), nameSortKey(b.name)) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      audiences.set(id, {
        kind: "groups",
        groups: listed.slice(0, AUDIENCE_NAMES),
        more: Math.max(0, listed.length - AUDIENCE_NAMES),
      });
    }
    return audiences;
  }

  /** The data grants of the subject's groups on one data source; none outside an agent's data sources. */
  dataGrants(datasourceId: string): Promise<DataGrant[]> {
    if (!this.#withinSources(datasourceId)) return Promise.resolve([]);
    let grants = this.#dataGrants.get(datasourceId);
    if (!grants) {
      grants = (async () => {
        const groupIds = [...this.#groupIds];
        if (groupIds.length === 0) return [];
        const rows = await this.#services.db
          .select()
          .from(dataGrants)
          .where(
            and(eq(dataGrants.datasourceId, datasourceId), inIds(dataGrants.groupId, groupIds)),
          );
        return rows.map(toDataGrant);
      })();
      this.#dataGrants.set(datasourceId, grants);
    }
    return grants;
  }

  /**
   * Reads together the data grants of several data sources that are about
   * to be asked about one by one; `dataGrants` then answers from them.
   */
  async loadDataGrants(datasourceIds: readonly string[]): Promise<void> {
    if (this.isAdmin) return;
    const missing = [...new Set(datasourceIds)].filter(
      (id) => this.#withinSources(id) && !this.#dataGrants.has(id),
    );
    const groupIds = [...this.#groupIds];
    if (missing.length === 0 || groupIds.length === 0) return;
    const rows = await this.#services.db
      .select()
      .from(dataGrants)
      .where(and(inIds(dataGrants.datasourceId, missing), inIds(dataGrants.groupId, groupIds)));
    await this.#keepDataGrants(missing, rows);
  }

  /**
   * Keeps the grants of whole data sources, for those not read yet: `rows`
   * holds every one of theirs. One read before with other grants has moved.
   */
  async #keepDataGrants(
    datasourceIds: readonly string[],
    rows: readonly (typeof dataGrants.$inferSelect)[],
  ): Promise<void> {
    const read = new Map<string, DataGrant[]>(datasourceIds.map((id) => [id, []]));
    for (const row of rows) read.get(row.datasourceId)?.push(toDataGrant(row));
    for (const [id, grants] of read) {
      const before = this.#dataGrants.get(id);
      if (!before) this.#dataGrants.set(id, Promise.resolve(grants));
      else if (!isDeepStrictEqual(factsOf(await before), factsOf(grants))) this.#moved = true;
    }
  }

  /**
   * What a list's statement needs to decide which collections the subject
   * has `need` on (`statements.ts`, `collectionAllows`): each collection
   * carrying a grant of their groups, with whether they have it there as
   * `collectionLevels` decides, their own tree, and an agent's narrowing.
   * As many collections as there are grants, whatever the tree.
   */
  contentReach(need: "view" | "edit"): Promise<ContentReach> {
    let reach = this.#contentReach.get(need);
    if (!reach) {
      reach = this.#decideContentReach(need);
      this.#contentReach.set(need, reach);
    }
    return reach;
  }

  async #decideContentReach(need: "view" | "edit"): Promise<ContentReach> {
    if (this.link || this.report) return { kind: "none" };
    const invocation = this.invocation;
    if (invocation) {
      if (!invocation.scopes.has("content:read")) return { kind: "none" };
      if (need === "edit" && !this.#drafting && !invocation.scopes.has("content:publish")) {
        return { kind: "none" };
      }
    }
    const within = invocation?.collectionIds ? [...invocation.collectionIds] : null;
    // Where an agent writes, as `#writesIn` decides: with no collection limit, its person's own
    // tree alone.
    if (need === "edit" && invocation && !this.#drafting && within === null) {
      const owner = this.subject.type === "user" ? this.subject.userId : null;
      return { kind: "some", every: false, owner, granted: [], allowed: [], within };
    }
    if (this.#personIsAdmin) {
      return { kind: "some", every: true, owner: null, granted: [], allowed: [], within };
    }
    const grants = await this.#loadContentGrants();
    const granted = [...new Set(grants.map((grant) => grant.collectionId))];
    await this.#ensureNodes(granted);
    const allowed = granted.filter((id) => {
      const path = pathOf(this.#nodes, id);
      return isWholePath(path) && contentAllows(this.#personLevel(path, grants), need);
    });
    const owner = this.subject.type === "user" ? this.subject.userId : null;
    return { kind: "some", every: false, owner, granted, allowed, within };
  }

  /**
   * What a list's statement needs to decide which tables the subject has
   * `need` on, and which data sources' SQL questions (`statements.ts`):
   * each data source, schema, and table a grant of their groups names, with
   * whether they have it there as `tableAccess` and `sourceAccess` decide.
   * As many as there are grants, whatever the sources hold.
   */
  dataReach(need: "view" | "query"): Promise<DataReach> {
    let reach = this.#dataReach.get(need);
    if (!reach) {
      reach = this.#decideDataReach(need);
      this.#dataReach.set(need, reach);
    }
    return reach;
  }

  /**
   * The questions built, as deep as a list follows, on one the subject may
   * not read at `need` (`statements.ts`, `builtOnUnreadStatement`), which a
   * list's statement leaves out: read once for this checker and level.
   */
  questionsBuiltOnUnread(need: "view" | "query"): Promise<BuiltOnUnread> {
    let unread = this.#builtOnUnread.get(need);
    if (!unread) {
      unread = this.#readBuiltOnUnread(need);
      this.#builtOnUnread.set(need, unread);
    }
    return unread;
  }

  async #readBuiltOnUnread(need: "view" | "query"): Promise<BuiltOnUnread> {
    const statement = builtOnUnreadStatement(
      await this.dataReach(need),
      await this.contentReach("view"),
    );
    if (statement === null) return { unread: [], uncertain: [] };
    const rows = rowsOf(await this.#services.db.execute(statement));
    return {
      unread: rows.flatMap((row) => (row.sure === true ? [String(row.id)] : [])),
      uncertain: rows.flatMap((row) => (row.sure === true ? [] : [String(row.id)])),
    };
  }

  /**
   * The person whose own work a list lets through where it cannot decide
   * from a row (`statements.ts`, `questionDataAllows`): the person, or an
   * agent's; null for the system.
   */
  get person(): string | null {
    return this.subject.type === "user" && !this.link ? this.subject.userId : null;
  }

  async #decideDataReach(need: "view" | "query"): Promise<DataReach> {
    if (this.link || this.report) return { kind: "every", within: [] };
    const within = this.invocation?.dataSourceIds ? [...this.invocation.dataSourceIds] : null;
    if (this.#personIsAdmin) return { kind: "every", within };
    const groupIds = [...this.#groupIds];
    const rows =
      groupIds.length === 0
        ? []
        : await this.#services.db
            .select()
            .from(dataGrants)
            .where(inIds(dataGrants.groupId, groupIds));
    const sources = [...new Set(rows.map((row) => row.datasourceId))].filter((id) =>
      this.#withinSources(id),
    );
    this.#everyDataGrant = rows.map(toDataGrant);
    await this.#keepDataGrants(sources, rows);
    const tableIds = [...new Set(rows.flatMap((row) => (row.tableId ? [row.tableId] : [])))];
    const granted =
      tableIds.length === 0
        ? []
        : await this.#services.db
            .select({ id: tables.id, datasourceId: tables.datasourceId, schema: tables.schema })
            .from(tables)
            .where(inIds(tables.id, tableIds));
    const reach = {
      kind: "some" as const,
      reachable: [] as string[],
      tablesAllowed: [] as string[],
      tablesRefused: [] as string[],
      schemasAllowed: [] as string[],
      schemasRefused: [] as string[],
      sourcesAllowed: [] as string[],
      native: [] as string[],
    };
    // A place no grant names: the source's own grants decide it, as for any table without one.
    const elsewhere = "00000000-0000-0000-0000-000000000000";
    for (const datasourceId of sources) {
      if (await this.hasAnyDataAccess(datasourceId)) reach.reachable.push(datasourceId);
      const at = (place: { tableId: string; schema: string | null }) =>
        this.tableAccess(datasourceId, place).then((access) => dataAllows(access.level, need));
      if (await at({ tableId: elsewhere, schema: null })) reach.sourcesAllowed.push(datasourceId);
      const schemas = new Set(
        rows.flatMap((row) =>
          row.datasourceId === datasourceId && row.schema !== null ? [row.schema] : [],
        ),
      );
      for (const schema of schemas) {
        const key = `${datasourceId}/${schema}`;
        ((await at({ tableId: elsewhere, schema }))
          ? reach.schemasAllowed
          : reach.schemasRefused
        ).push(key);
      }
      for (const table of granted.filter((each) => each.datasourceId === datasourceId)) {
        ((await at({ tableId: table.id, schema: table.schema }))
          ? reach.tablesAllowed
          : reach.tablesRefused
        ).push(table.id);
      }
      const whole = await this.sourceAccess(datasourceId);
      if (
        need === "view" ? dataAllows(whole.level, "view") : whole.level === "query" && whole.native
      ) {
        reach.native.push(datasourceId);
      }
    }
    return reach;
  }

  /** Loads the nodes of these collections and their ancestors, keeping those already loaded. */
  async #ensureNodes(ids: readonly string[]): Promise<void> {
    const missing = ids.filter((id) => !this.#nodes.has(id));
    if (missing.length === 0) return;
    for (const [id, node] of await loadCollectionNodes(this.#services.db, missing)) {
      const before = this.#nodes.get(id);
      if (before && nodeFact(before) !== nodeFact(node)) this.#moved = true;
      this.#nodes.set(id, node);
    }
  }

  /** A collection's node and its ancestors, nearest first; empty if it does not exist. */
  async collectionPath(id: string): Promise<CollectionNode[]> {
    await this.#ensureNodes([id]);
    return pathOf(this.#nodes, id);
  }

  /**
   * Whether a collection holds, at any depth, one the subject may not edit.
   * A collection's level differs from the one it is in only where a grant
   * of the subject's groups is, so only collections with such a grant are
   * decided: as many as there are grants, whatever the tree.
   */
  async holdsBelowEdit(id: string): Promise<boolean> {
    if (this.isAdmin) return false;
    const granted = [...new Set((await this.#loadContentGrants()).map((g) => g.collectionId))];
    await this.#ensureNodes(granted);
    const inside = granted.filter(
      (other) => other !== id && pathOf(this.#nodes, other).some((node) => node.id === id),
    );
    if (inside.length === 0) return false;
    const levels = await this.collectionLevels(inside);
    return inside.some((other) => levels.get(other) !== "edit");
  }

  /**
   * Whether a collection, or one it holds at any depth, carries grants of
   * its own (of any group): sharing that a personal collection would undo.
   */
  async carriesGrants(id: string): Promise<boolean> {
    const rows = await this.#services.db
      .selectDistinct({ collectionId: contentGrants.collectionId })
      .from(contentGrants);
    const granted = rows.map((row) => row.collectionId);
    if (granted.includes(id)) return true;
    await this.#ensureNodes(granted);
    return granted.some((other) => pathOf(this.#nodes, other).some((node) => node.id === id));
  }

  /** The person whose personal collection this is (or is inside), or null. */
  async personalOwner(collectionId: string): Promise<string | null> {
    const path = await this.collectionPath(collectionId);
    return path.at(-1)?.ownerId ?? null;
  }

  /**
   * The subject's level on collections, by id. Personal collections are
   * their owner's (and administrators'); others follow content grants,
   * each inheriting from the nearest ancestor with a grant per group.
   * A collection that does not exist, or whose path does not reach the top
   * of its tree (a cycle), is `none` for everyone.
   */
  async collectionLevels(ids: readonly string[]): Promise<Map<string, ContentLevel>> {
    await this.#ensureNodes(ids);
    const grants = this.#personIsAdmin ? [] : await this.#loadContentGrants();
    const levels = new Map<string, ContentLevel>();
    for (const id of ids) {
      const path = pathOf(this.#nodes, id);
      if (!isWholePath(path)) {
        levels.set(id, "none");
        continue;
      }
      levels.set(id, this.#narrowContent(this.#personLevel(path, grants), path));
    }
    return levels;
  }

  /** The person's own level on a collection whose whole path is known. */
  #personLevel(path: readonly CollectionNode[], grants: readonly ContentGrant[]): ContentLevel {
    if (this.#personIsAdmin) return "edit";
    const owner = path.at(-1)?.ownerId ?? null;
    if (owner !== null) {
      return this.subject.type === "user" && owner === this.subject.userId ? "edit" : "none";
    }
    return resolveContentLevel(
      grants,
      this.#groupIds,
      path.map((node) => node.id),
    );
  }

  async collectionLevel(id: string): Promise<ContentLevel> {
    return (await this.collectionLevels([id])).get(id) ?? "none";
  }

  /** The collection that decides a question's access: its own, or its dashboard's. */
  async questionCollection(place: QuestionPlace): Promise<string | null> {
    if (place.collectionId !== null) return place.collectionId;
    if (place.dashboardId === null) return null;
    const [dashboard] = await this.#services.db
      .select({ collectionId: dashboards.collectionId })
      .from(dashboards)
      .where(eq(dashboards.id, place.dashboardId));
    return dashboard?.collectionId ?? null;
  }

  /**
   * Every group that can open what is in a collection, not only the first
   * named (`collectionAudiences`), by the same rules: its owner alone for a
   * personal collection; everyone when Everyone is among them; no group
   * (administrators alone) when its path does not reach the top.
   */
  async openers(id: string): Promise<Openers> {
    const { nodes, grants } = await this.#openTo([id]);
    const path = pathOf(nodes, id);
    if (!isWholePath(path)) return { kind: "groups", groupIds: [] };
    if (path.at(-1)?.ownerId != null) return { kind: "personal" };
    const can = groupsThatCanSee(
      grants,
      path.map((node) => node.id),
    );
    return can.includes(EVERYONE_GROUP_ID)
      ? { kind: "everyone" }
      : { kind: "groups", groupIds: can };
  }

  /** Who can open what is in one collection; administrators alone for one that does not exist. */
  async collectionAudience(id: string | null): Promise<CollectionAudience> {
    if (id === null) return { kind: "groups", groups: [], more: 0 };
    return (
      (await this.collectionAudiences([id])).get(id) ?? { kind: "groups", groups: [], more: 0 }
    );
  }

  /** The subject's content level on a question: its collection's, or its dashboard's collection's. */
  async questionContentLevel(place: QuestionPlace): Promise<ContentLevel> {
    const collectionId = await this.questionCollection(place);
    return collectionId === null ? "none" : this.collectionLevel(collectionId);
  }

  /** The subject's access to one table, with the row policies that limit it. */
  async tableAccess(
    datasourceId: string,
    table: { tableId: string; schema: string | null },
  ): Promise<TableAccess> {
    if (!this.#withinSources(datasourceId)) return { level: "none", rows: [] };
    if (this.link && !this.link.tables.has(table.tableId)) return { level: "none", rows: [] };
    const access: TableAccess = this.#personIsAdmin
      ? { level: "query", rows: "all" }
      : resolveTableAccess(
          await this.dataGrants(datasourceId),
          this.#groupIds,
          datasourceId,
          table,
        );
    return (this.link || this.report) && access.level === "query"
      ? { ...access, level: "view" }
      : access;
  }

  /**
   * Answers depend on the effective union, not on which groups gave it.
   * Bind the digest to the person and table so it cannot identify matching
   * policies across people or be used to guess a policy or attribute.
   */
  tableAccessKey(
    secrets: Services["secrets"],
    id: string,
    access: TableAccess,
    fields: TableMetadata["fields"],
  ): string {
    const subject = this.subject;
    const attributes = new Set<string>();
    const policies =
      access.rows === "all"
        ? "all"
        : [
            ...new Set(
              access.rows.map((policy) => {
                walkExpr(policy, (node) => {
                  if (node.type === "attribute") attributes.add(node.name);
                });
                return JSON.stringify(policy);
              }),
            ),
          ].sort();
    return secrets.digest(
      "table-access",
      JSON.stringify([
        subject.type === "user" ? subject.userId : null,
        id,
        access.level,
        policies,
        [...attributes]
          .sort()
          .map((name) => (subject.type === "user" ? subject.attributes[name] : null)),
        fields.map((field) => JSON.stringify([field.id, field.visibility])).sort(),
      ]),
    );
  }

  /**
   * The subject's access to a whole data source, which native queries need.
   * An agent writes SQL only with `data:sql`, and where its person may.
   */
  async sourceAccess(datasourceId: string): Promise<SourceAccess> {
    if (!this.#withinSources(datasourceId)) return { level: "none", native: false };
    const access: SourceAccess = this.#personIsAdmin
      ? { level: "query", native: true }
      : resolveSourceAccess(await this.dataGrants(datasourceId), this.#groupIds, datasourceId);
    const invocation = this.invocation;
    if (this.link)
      return {
        level:
          this.link.nativeSources.has(datasourceId) && access.level !== "none" ? "view" : "none",
        native: false,
      };
    if (this.report) return { level: access.level === "none" ? "none" : "view", native: false };
    if (invocation && !invocation.scopes.has("data:sql")) return { ...access, native: false };
    return access;
  }

  /**
   * Access to a table named as a query names it. A table Novi does not
   * know (never synced, or inactive) cannot be decided, so it is `none`
   * for everyone but administrators.
   */
  namedTableAccess(
    datasourceId: string,
    ref: { schema: string | null; table: string },
  ): Promise<TableAccess> {
    const key = JSON.stringify([datasourceId, ref.schema, ref.table]);
    let access = this.#namedTables.get(key);
    if (!access) {
      access = this.#lookUpNamedTable(datasourceId, ref);
      this.#namedTables.set(key, access);
    }
    return access;
  }

  async #lookUpNamedTable(
    datasourceId: string,
    ref: { schema: string | null; table: string },
  ): Promise<TableAccess> {
    if (this.isAdmin) return { level: "query", rows: "all" };
    if (!this.#withinSources(datasourceId)) return { level: "none", rows: [] };
    const [table] = await this.#services.db
      .select({ id: tables.id, schema: tables.schema })
      .from(tables)
      .where(
        and(
          eq(tables.datasourceId, datasourceId),
          ref.schema === null ? isNull(tables.schema) : eq(tables.schema, ref.schema),
          eq(tables.name, ref.table),
          eq(tables.active, true),
        ),
      );
    if (!table) return { level: "none", rows: [] };
    return this.tableAccess(datasourceId, { tableId: table.id, schema: table.schema });
  }

  /** Whether the subject may see a data source at all: any table at `view` or more. */
  async hasAnyDataAccess(datasourceId: string): Promise<boolean> {
    if (!this.#withinSources(datasourceId)) return false;
    if (this.#personIsAdmin) return true;
    const grants = await this.dataGrants(datasourceId);
    return grants.some((grant) => grant.level !== "none");
  }

  // -- Refusals ---------------------------------------------------------------

  /**
   * Refuses unless the subject has at least `need` on a collection. One
   * the subject may not see answers as one that does not exist (`unseen`).
   */
  async requireCollection(id: string, need: ContentLevel, what = "collection"): Promise<void> {
    const level = await this.collectionLevel(id);
    if (!contentAllows(level, need)) throw refusal(level, need, what);
  }
}

/** Whether `have` allows `need` on content. */
export function contentAllows(have: ContentLevel, need: ContentLevel): boolean {
  const order: Record<ContentLevel, number> = { none: 0, view: 1, edit: 2 };
  return order[have] >= order[need];
}

/** Whether `have` allows `need` on data. */
export const dataAllows = (have: DataLevel, need: DataLevel): boolean =>
  dataLevels.allows(have, need);

/**
 * Whether the subject is told what is learnt from all of a table's rows:
 * how many there are (its row estimate) and each field's profile of values.
 * Only someone who may see the table and reads all of it, with no row
 * policy narrowing what they read; anyone else, through a table's metadata,
 * an agent's tool, or an answer that is the table whole, is told neither.
 * Decided here alone.
 *
 * | Access to the table | Told |
 * | --- | --- |
 * | `view` or `query`, every row | yes |
 * | `view` or `query`, under a row policy | no |
 * | none | no |
 */
export const seesAllRows = (access: TableAccess): boolean =>
  dataAllows(access.level, "view") && access.rows === "all";

/** The kinds of content a route names by id. */
export type ContentKind = "collection" | "question" | "dashboard";

/**
 * The one answer for a collection, question, or dashboard that does not
 * exist and for one the subject may not see, whatever the request sent: a
 * route decides access first and tells nothing more, so an id tells
 * nobody whether, or what, it names.
 */
export function unseen(what: ContentKind): NoviError {
  return new NoviError("not-found", `There is no such ${what}, or you do not have access to it.`);
}

/**
 * The one answer for a data source that does not exist and for one the
 * subject may not use (`hasAnyDataAccess`): access is decided first, so an
 * id tells nobody whether it names a source, or of what engine.
 */
export function unseenSource(): NoviError {
  return new NoviError(
    "not-found",
    "There is no such data source, or you do not have access to it.",
  );
}

/** The error for a subject whose level falls short. */
export function refusal(have: ContentLevel, need: ContentLevel, what: string): NoviError {
  if (have === "none") {
    if (what === "collection" || what === "question" || what === "dashboard") return unseen(what);
    return new NoviError("forbidden", `You do not have access to this ${what}.`);
  }
  return new NoviError(
    "forbidden",
    need === "edit"
      ? `You can see this ${what} but not change it. Ask an administrator for edit access.`
      : `You do not have access to this ${what}.`,
  );
}

/**
 * A checker for one subject, for the length of one request or job. Given a
 * transaction (`{ db: tx }`), it reads grants and collections as that
 * transaction sees them: a change decides inside its own transaction.
 */
export function accessFor(services: CheckerServices, subject: Subject): AccessChecker {
  return new AccessChecker(services, subject);
}

/**
 * The checker that judges what an agent drafts as its person will save it:
 * the token's data sources and collections still limit it, but not where
 * an agent may write or what it may change unseen, since the person saves
 * a draft themselves. Refused for an agent without `drafts:write`; a
 * person's own checker is returned as it is.
 */
export function draftingChecker(services: CheckerServices, checker: AccessChecker): AccessChecker {
  const invocation = checker.invocation;
  if (!invocation || checker.subject.type !== "user") return checker;
  if (!invocation.scopes.has("drafts:write")) {
    throw new NoviError(
      "forbidden",
      "This token may not save drafts. Its owner can make one with the scope to save drafts.",
    );
  }
  return new AccessChecker(services, checker.subject, { drafting: true });
}
