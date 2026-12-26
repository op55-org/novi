import { z } from "zod";
import { NoviError } from "./errors.ts";
import { type Expr, exprSchema, walkExpr } from "./expr.ts";
import { idSchema } from "./ids.ts";

/**
 * Permissions: their vocabulary, and the rules that combine grants into what
 * one person may do. The rules are pure functions so that the server decides
 * with them and the admin screens explain with them.
 *
 * Grants are given to groups. Within one group the most specific grant
 * applies; across a person's groups the most permissive result does. There is
 * no "deny": `none` in one group never removes what another group gives.
 */

/** What a group may do with a collection and what it holds. */
export const CONTENT_LEVELS = ["none", "view", "edit"] as const;
export const contentLevelSchema = z.enum(CONTENT_LEVELS);
export type ContentLevel = z.infer<typeof contentLevelSchema>;

/**
 * What a group may do with a data source, a schema, or a table: nothing, see
 * the results of saved questions and dashboards, or build questions of its own.
 */
export const DATA_LEVELS = ["none", "view", "query"] as const;
export const dataLevelSchema = z.enum(DATA_LEVELS);
export type DataLevel = z.infer<typeof dataLevelSchema>;

const rank = <T extends string>(levels: readonly T[]) => {
  const order = new Map(levels.map((level, index) => [level, index]));
  return {
    /** Whether `have` allows what `need` asks for. */
    allows: (have: T, need: T): boolean => order.get(have)! >= order.get(need)!,
    /** The more permissive of the two. */
    max: (a: T, b: T): T => (order.get(a)! >= order.get(b)! ? a : b),
    /** The less permissive of the two. */
    min: (a: T, b: T): T => (order.get(a)! <= order.get(b)! ? a : b),
  };
};

export const contentLevels = rank(CONTENT_LEVELS);
export const dataLevels = rank(DATA_LEVELS);

/** The built-in groups' ids. Every user is in Everyone; it has no membership rows. */
export const EVERYONE_GROUP_ID = "00000000-0000-7000-8000-000000000001";
export const ADMIN_GROUP_ID = "00000000-0000-7000-8000-000000000002";

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

export const contentGrantSchema = z.strictObject({
  groupId: idSchema,
  collectionId: idSchema,
  level: contentLevelSchema,
});
export type ContentGrant = z.infer<typeof contentGrantSchema>;

/**
 * A person's level on a collection.
 *
 * `path` is the collection's id followed by its ancestors', nearest first.
 * For each group, the nearest collection on the path with a grant to that
 * group decides (a sub-collection inherits until it is given a grant of its
 * own); the person gets the highest level among their groups. No grant
 * anywhere on the path is `none`.
 *
 * Personal collections are not resolved here: they are their owner's.
 */
export function resolveContentLevel(
  grants: readonly ContentGrant[],
  groupIds: ReadonlySet<string>,
  path: readonly string[],
): ContentLevel {
  let level: ContentLevel = "none";
  for (const groupId of groupIds) {
    for (const collectionId of path) {
      const grant = grants.find((g) => g.groupId === groupId && g.collectionId === collectionId);
      if (grant) {
        level = contentLevels.max(level, grant.level);
        break;
      }
    }
  }
  return level;
}

/**
 * Content grants by the collection they are on, made once for deciding
 * many paths against the same grants: deciding a path then reads the
 * grants on its collections alone, never every grant.
 */
export class ContentGrantIndex {
  readonly #byCollection = new Map<string, ContentGrant[]>();
  /** How many grants deciding has read so far: what a caller may hold to what it decided. */
  reads = 0;

  constructor(grants: readonly ContentGrant[]) {
    for (const grant of grants) {
      const at = this.#byCollection.get(grant.collectionId);
      if (at) at.push(grant);
      else this.#byCollection.set(grant.collectionId, [grant]);
    }
  }

  /** The grants on one collection. */
  on(collectionId: string): readonly ContentGrant[] {
    const at = this.#byCollection.get(collectionId) ?? [];
    this.reads += at.length + 1;
    return at;
  }
}

/**
 * The groups whose members can open what is in a collection: each group
 * whose level on it, as `resolveContentLevel` decides for that group alone,
 * is `view` or more (the nearest grant to the group on the path decides).
 * Only groups that some grant names can be among them. Administrators can
 * open everything whatever this says. `path` is as for
 * `resolveContentLevel`; the path is walked once, reading only the grants
 * on its collections, so pass a `ContentGrantIndex` to decide many.
 */
export function groupsThatCanSee(
  grants: readonly ContentGrant[] | ContentGrantIndex,
  path: readonly string[],
): string[] {
  const index = grants instanceof ContentGrantIndex ? grants : new ContentGrantIndex(grants);
  const decided = new Map<string, ContentLevel>();
  for (const collectionId of path) {
    for (const grant of index.on(collectionId)) {
      if (!decided.has(grant.groupId)) decided.set(grant.groupId, grant.level);
    }
  }
  return [...decided].flatMap(([groupId, level]) =>
    contentLevels.allows(level, "view") ? [groupId] : [],
  );
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export const dataScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("source") }),
  z.strictObject({ kind: z.literal("schema"), schema: z.string().min(1).max(255) }),
  z.strictObject({ kind: z.literal("table"), tableId: idSchema }),
]);
export type DataScope = z.infer<typeof dataScopeSchema>;

/** A group's access to a data source, or to one schema or table of it. */
export interface DataGrant {
  groupId: string;
  datasourceId: string;
  scope: DataScope;
  level: DataLevel;
  /** Whether the group may write native queries. On a `source` grant at level `query` only. */
  native?: boolean | undefined;
  /**
   * A row policy: a condition over the table's columns, which may read user
   * attributes, that limits the rows this grant lets the group see. On a
   * `table` grant only.
   */
  rowPolicy?: Expr | undefined;
}

export const dataGrantSchema: z.ZodType<DataGrant> = z
  .strictObject({
    groupId: idSchema,
    datasourceId: idSchema,
    scope: dataScopeSchema,
    level: dataLevelSchema,
    native: z.boolean().optional(),
    rowPolicy: exprSchema.optional(),
  })
  .refine((grant) => !grant.native || (grant.scope.kind === "source" && grant.level === "query"), {
    message: "Native queries can be allowed only on a whole data source the group may query.",
  })
  .refine((grant) => grant.rowPolicy === undefined || grant.scope.kind === "table", {
    message: "A row policy belongs to a grant on one table.",
  })
  .refine((grant) => grant.rowPolicy === undefined || grant.level !== "none", {
    message: "A row policy needs a grant that lets the group see the table.",
  });

/** Each table grant must belong to this source and name only active columns of that table. */
export function checkGrantTables(
  datasourceId: string,
  grants: readonly DataGrant[],
  tables: ReadonlyMap<string, { datasourceId: string; name: string }>,
  columnsOf: (id: string) => readonly string[],
): void {
  for (const { scope, rowPolicy } of grants) {
    if (scope.kind !== "table") continue;
    const table = tables.get(scope.tableId);
    if (table?.datasourceId !== datasourceId) {
      throw new NoviError(
        "invalid-request",
        "A grant names a table that is not in this data source.",
      );
    }
    if (rowPolicy) checkRowPolicy(rowPolicy, new Set(columnsOf(scope.tableId)), table.name);
  }
}

/**
 * Checks a row policy against its table: every column it reads must be an
 * active column of the table, read directly (not through a join, a foreign
 * key, or a custom column). User attributes and literals are allowed.
 */
function checkRowPolicy(policy: Expr, columns: ReadonlySet<string>, table: string): void {
  walkExpr(policy, (node) => {
    if (node.type === "custom") {
      throw new NoviError(
        "invalid-request",
        `A row policy on ${table} cannot use a custom column; write the condition over the table's own columns.`,
      );
    }
    if (node.type === "column") {
      if (node.join !== undefined || node.via !== undefined) {
        throw new NoviError(
          "invalid-request",
          `A row policy on ${table} can read only the table's own columns, not those of other tables.`,
        );
      }
      if (!columns.has(node.name)) {
        throw new NoviError(
          "invalid-request",
          `A row policy on ${table} reads the column "${node.name}", which the table does not have.`,
        );
      }
    }
  });
}

/** A person's access to one table. */
export interface TableAccess {
  level: DataLevel;
  /**
   * The rows they may see: all of them, or those matching any of these
   * policies. Empty when `level` is `none`.
   */
  rows: "all" | Expr[];
}

const SPECIFICITY = { table: 2, schema: 1, source: 0 } as const;

/** A table, or a schema as a place without a table of its own (`tableId` null). */
interface Place {
  tableId: string | null;
  schema: string | null;
}

function appliesTo(scope: DataScope, place: Place): boolean {
  if (scope.kind === "source") return true;
  if (scope.kind === "schema") return place.schema !== null && scope.schema === place.schema;
  return scope.tableId === place.tableId;
}

/** The grant that decides a group's access to a place: the most specific that covers it. */
function decidingGrant(
  grants: readonly DataGrant[],
  groupId: string,
  datasourceId: string,
  place: Place,
): DataGrant | undefined {
  let best: DataGrant | undefined;
  for (const grant of grants) {
    if (grant.groupId !== groupId || grant.datasourceId !== datasourceId) continue;
    if (!appliesTo(grant.scope, place)) continue;
    if (!best || SPECIFICITY[grant.scope.kind] > SPECIFICITY[best.scope.kind]) best = grant;
  }
  return best;
}

/**
 * A person's access to a table.
 *
 * - **Within a group** the most specific grant that covers the table applies:
 *   the table's own, else its schema's, else the data source's. A group with
 *   none of these gives nothing.
 * - **Across groups** the level is the highest any group gives.
 * - **Rows.** Each group that gives at least `view` gives its grant's rows:
 *   those matching its row policy, or all rows when it has none. The person
 *   sees the union, so one group without a policy lifts every other group's.
 *   The same rows apply to saved questions and to questions being built.
 */
export function resolveTableAccess(
  grants: readonly DataGrant[],
  groupIds: ReadonlySet<string>,
  datasourceId: string,
  table: { tableId: string; schema: string | null },
): TableAccess {
  let level: DataLevel = "none";
  let unrestricted = false;
  const policies: Expr[] = [];
  for (const groupId of groupIds) {
    const best = decidingGrant(grants, groupId, datasourceId, table);
    if (!best || best.level === "none") continue;
    level = dataLevels.max(level, best.level);
    if (best.rowPolicy === undefined) unrestricted = true;
    else policies.push(best.rowPolicy);
  }
  if (level === "none") return { level, rows: [] };
  return { level, rows: unrestricted ? "all" : policies };
}

/**
 * The level a group's wider grants give a schema or a table: what it would
 * have there without its own grant. A table follows its schema's grant,
 * else the source's; a schema follows the source's. `none` without either.
 */
export function widerLevel(
  grants: readonly DataGrant[],
  groupId: string,
  datasourceId: string,
  scope: Exclude<DataScope, { kind: "source" }>,
  /** The table's schema, for a table. */
  schema: string | null,
): DataLevel {
  const place: Place =
    scope.kind === "table"
      ? { tableId: scope.tableId, schema }
      : { tableId: null, schema: scope.schema };
  const wider = grants.filter(
    (grant) => grant.scope.kind !== scope.kind || !appliesTo(grant.scope, place),
  );
  return decidingGrant(wider, groupId, datasourceId, place)?.level ?? "none";
}

/**
 * Whether a group's grant on a schema or a table changes nothing now: it
 * has no row policy, and the group's wider grants give the same level
 * without it. It still matters later, since it keeps its level when a
 * wider grant changes; the admin screens mark it, and never drop it.
 */
export function grantChangesNothing(
  grants: readonly DataGrant[],
  grant: DataGrant,
  /** The table's schema, for a table grant. */
  schema: string | null,
): boolean {
  if (grant.scope.kind === "source" || grant.rowPolicy !== undefined) return false;
  return grant.level === widerLevel(grants, grant.groupId, grant.datasourceId, grant.scope, schema);
}

/**
 * The grant that decides one group's access at a schema or a table, or on
 * the whole source: the most specific of its grants that covers the place.
 * Undefined when none does (the group gives nothing there).
 */
export function groupGrantAt(
  grants: readonly DataGrant[],
  groupId: string,
  datasourceId: string,
  scope: DataScope,
  /** The table's schema, for a table. */
  schema: string | null,
): DataGrant | undefined {
  if (scope.kind === "source") {
    return grants.find(
      (grant) =>
        grant.groupId === groupId &&
        grant.datasourceId === datasourceId &&
        grant.scope.kind === "source",
    );
  }
  const place: Place =
    scope.kind === "table"
      ? { tableId: scope.tableId, schema }
      : { tableId: null, schema: scope.schema };
  return decidingGrant(grants, groupId, datasourceId, place);
}

/**
 * How one group's members are among other groups', as the server counts
 * them: the groups that hold every one of them, and those that hold some.
 * Everyone holds every group's members and is not listed.
 */
export interface GroupOverlap {
  groupId: string;
  /** Other groups that hold every member of this one. */
  within: readonly string[];
  /** Other groups that hold some of its members, not all. */
  sharing: readonly string[];
}

/**
 * What a change to one group's grants on a data source does to the people
 * in it, worked out with the rules that decide (`resolveTableAccess`,
 * `resolveSourceAccess`) over the grants before and after it:
 *
 * - `changes`: something changes for its members.
 * - `own`: nothing changes for anyone: the group's own wider grants give
 *   the same.
 * - `nothing`: nothing changes for anyone in it, since `groupId` holds every
 *   one of them and gives at least as much, before and after.
 * - `some`: nothing changes for those also in one of `groupIds`, which give
 *   at least as much; it changes for the rest.
 */
export type GrantChangeEffect =
  | { kind: "changes" }
  | { kind: "own" }
  | { kind: "nothing"; groupId: string }
  | { kind: "some"; groupIds: string[] };

/** Whether a set of groups has the same access before and after, on every table and the source. */
function sameAccessFor(
  before: readonly DataGrant[],
  after: readonly DataGrant[],
  groupIds: ReadonlySet<string>,
  datasourceId: string,
  tables: readonly { tableId: string; schema: string | null }[],
): boolean {
  const was = resolveSourceAccess(before, groupIds, datasourceId);
  const is = resolveSourceAccess(after, groupIds, datasourceId);
  if (was.level !== is.level || was.native !== is.native) return false;
  return tables.every((table) => {
    const one = resolveTableAccess(before, groupIds, datasourceId, table);
    const two = resolveTableAccess(after, groupIds, datasourceId, table);
    return one.level === two.level && JSON.stringify(one.rows) === JSON.stringify(two.rows);
  });
}

/** The grants of the groups asked about on one data source, by group, each group's in their order. */
function grantsByGroup(
  grants: readonly DataGrant[],
  asked: ReadonlySet<string>,
  datasourceId: string,
): ReadonlyMap<string, readonly DataGrant[]> {
  const byGroup = new Map<string, DataGrant[]>();
  for (const grant of grants) {
    if (grant.datasourceId !== datasourceId || !asked.has(grant.groupId)) continue;
    const own = byGroup.get(grant.groupId);
    if (own) own.push(grant);
    else byGroup.set(grant.groupId, [grant]);
  }
  return byGroup;
}

/**
 * The grants held on one side only. A grant is told by the object that holds
 * it: one read again is taken to differ, which costs a decision and changes
 * no answer.
 */
function onOneSide(
  before: ReadonlyMap<string, readonly DataGrant[]>,
  after: ReadonlyMap<string, readonly DataGrant[]>,
): DataGrant[] {
  const was = new Set([...before.values()].flat());
  const is = new Set([...after.values()].flat());
  return [
    ...[...was].filter((grant) => !is.has(grant)),
    ...[...is].filter((grant) => !was.has(grant)),
  ];
}

/**
 * What changing `groupId`'s grants from `before` to `after` does to the
 * people in that group (see `GrantChangeEffect`). A person's access is the
 * most permissive of their groups', so a member also in another group is
 * unaffected when that group alone with this one gives them the same
 * before and after; their other groups, whose grants do not change, add
 * the same either way. `tables` are the source's tables, or the ones
 * `decidingTables` gives for the grants before and after together;
 * `overlap` is the group's, from the server (Everyone holds every group's
 * members).
 */
export function grantChangeEffect(
  before: readonly DataGrant[],
  after: readonly DataGrant[],
  groupId: string,
  datasourceId: string,
  tables: readonly { tableId: string; schema: string | null }[],
  overlap: GroupOverlap | undefined,
): GrantChangeEffect {
  const within = [
    ...(groupId === EVERYONE_GROUP_ID ? [] : [EVERYONE_GROUP_ID]),
    ...(overlap?.within ?? []),
  ].filter((other) => other !== groupId);
  const sharing = (overlap?.sharing ?? []).filter((other) => other !== groupId);
  // The permissions screens ask this of every exception they show, among all
  // of a source's grants. So the grants are gone through once, and each
  // decision reads those of the groups it is about.
  const asked = new Set([groupId, ...within, ...sharing]);
  const was = grantsByGroup(before, asked, datasourceId);
  const is = grantsByGroup(after, asked, datasourceId);
  // A table none of the differing grants covers is decided by the same
  // grants on both sides, and so the same.
  const differing = onOneSide(was, is);
  const touched = tables.filter((table) => differing.some((each) => appliesTo(each.scope, table)));
  const same = (groups: string[]) =>
    sameAccessFor(
      groups.flatMap((group) => was.get(group) ?? []),
      groups.flatMap((group) => is.get(group) ?? []),
      new Set(groups),
      datasourceId,
      touched,
    );
  if (same([groupId])) return { kind: "own" };
  const whole = within.find((other) => same([groupId, other]));
  if (whole !== undefined) return { kind: "nothing", groupId: whole };
  const some = sharing.filter((other) => same([groupId, other]));
  return some.length > 0 ? { kind: "some", groupIds: some } : { kind: "changes" };
}

/**
 * What a data source holds, as far as its grants tell its tables apart:
 * the tables they name, how many tables each schema they name holds, and
 * how many it holds in all. The permissions screens read this instead of
 * every table.
 */
export interface GrantedPlaces {
  /** The schema of each table a grant names that is there, by id. */
  tables: ReadonlyMap<string, string | null>;
  /** How many tables each schema a grant names holds. One left out is taken to hold some. */
  schemas: ReadonlyMap<string, number>;
  /** How many tables the source holds. */
  tableCount: number;
}

/**
 * Tables on which `grants` decide the same as on all of a source's tables:
 * each table a grant names, and in place of the others, one standing for
 * those of each schema a grant names and one for the rest, when there are
 * any. A table no grant names gets what its schema's grant gives, or else
 * the source's, so those of one schema are decided alike. A stand-in's id
 * is no table's. For `grantChangeEffect`, with the grants before and after
 * a change together; where a count is not known, the stand-in is kept, so
 * a change is never said to change nothing for want of one.
 */
export function decidingTables(
  grants: readonly DataGrant[],
  datasourceId: string,
  places: GrantedPlaces,
): { tableId: string; schema: string | null }[] {
  const named = new Map<string, string | null>();
  const schemas = new Set<string>();
  for (const grant of grants) {
    if (grant.datasourceId !== datasourceId) continue;
    if (grant.scope.kind === "schema") schemas.add(grant.scope.schema);
    if (grant.scope.kind !== "table") continue;
    const schema = places.tables.get(grant.scope.tableId);
    // A table that is gone is decided for nobody.
    if (schema !== undefined) named.set(grant.scope.tableId, schema);
  }
  const deciding = [...named].map(([tableId, schema]) => ({ tableId, schema }));
  const namedIn = new Map<string | null, number>();
  for (const schema of named.values()) namedIn.set(schema, (namedIn.get(schema) ?? 0) + 1);
  let rest: number | undefined = places.tableCount;
  for (const schema of schemas) {
    const count = places.schemas.get(schema);
    if (count === undefined || count > (namedIn.get(schema) ?? 0)) {
      deciding.push({ tableId: `\u0000schema\u0000${schema}`, schema });
    }
    rest = count === undefined || rest === undefined ? undefined : rest - count;
  }
  if (rest !== undefined) {
    for (const schema of named.values()) {
      if (schema === null || !schemas.has(schema)) rest -= 1;
    }
  }
  if (rest === undefined || rest > 0) deciding.push({ tableId: "\u0000rest", schema: null });
  return deciding;
}

/** A person's access to one table, and which of their groups make it so. */
export interface ExplainedTableAccess extends TableAccess {
  /** Their groups that each give `level` on their own. Empty when it is `none`. */
  levelBy: string[];
  /**
   * Their groups that decide the rows. When they see every row: the groups
   * that give the table without a row policy, which lift any other group's.
   * When rows are limited: the groups whose policies limit them. Empty when
   * `level` is `none`.
   */
  rowsBy: string[];
}

/**
 * A person's access to a table, as `resolveTableAccess` decides it, with
 * the groups behind its two parts: the level, and the rows. The admin
 * screens explain one person's access with this, so the explanation is
 * the decision.
 */
export function explainTableAccess(
  grants: readonly DataGrant[],
  groupIds: ReadonlySet<string>,
  datasourceId: string,
  table: { tableId: string; schema: string | null },
): ExplainedTableAccess {
  const access = resolveTableAccess(grants, groupIds, datasourceId, table);
  const levelBy: string[] = [];
  const rowsBy: string[] = [];
  if (access.level === "none") return { ...access, levelBy, rowsBy };
  for (const groupId of groupIds) {
    const own = resolveTableAccess(grants, new Set([groupId]), datasourceId, table);
    if (own.level === "none") continue;
    if (own.level === access.level) levelBy.push(groupId);
    // Every row comes from a group without a policy; limited rows from every group that gives any.
    if (access.rows !== "all" || own.rows === "all") rowsBy.push(groupId);
  }
  return { ...access, levelBy, rowsBy };
}

/** A person's access to a whole data source, which native queries need. */
export interface SourceAccess {
  /** The level they hold on every table of the source, with every row. */
  level: DataLevel;
  /** Whether they may write native queries. */
  native: boolean;
}

/** What one group gives on a whole data source, and what lowers it. */
export interface GroupSourceAccess extends SourceAccess {
  /**
   * The group's narrower grants that keep it from giving the whole source
   * what its grant on the source says: one at a lower level, or one with a
   * row policy. Empty when nothing lowers it.
   */
  loweredBy: DataGrant[];
}

/**
 * What one group gives on a whole data source: its grant on the source
 * itself, lowered by its own narrower grants (a schema or table at a lower
 * level, or any row policy, means it does not give the whole source).
 * Writing native queries needs `query` here and the source grant's
 * `native`. The admin screens say a group's sentence with this.
 */
export function resolveGroupSourceAccess(
  grants: readonly DataGrant[],
  groupId: string,
  datasourceId: string,
): GroupSourceAccess {
  const own = grants.filter((g) => g.groupId === groupId && g.datasourceId === datasourceId);
  const source = own.find((g) => g.scope.kind === "source");
  if (!source) return { level: "none", native: false, loweredBy: [] };
  let level = source.level;
  const loweredBy: DataGrant[] = [];
  for (const grant of own) {
    if (grant.scope.kind === "source") continue;
    const gives = grant.rowPolicy === undefined ? grant.level : "none";
    if (!dataLevels.allows(gives, source.level)) loweredBy.push(grant);
    level = dataLevels.min(level, gives);
  }
  return { level, native: level === "query" && source.native === true, loweredBy };
}

/**
 * A person's access to a whole data source: what one of their groups gives
 * on it (`resolveGroupSourceAccess`). Native queries cannot be limited to
 * tables or rows, so running one needs `view` here, and writing one needs
 * `query` and `native`.
 *
 * It is deliberately conservative: two groups that together cover a source
 * but neither alone do not count.
 */
export function resolveSourceAccess(
  grants: readonly DataGrant[],
  groupIds: ReadonlySet<string>,
  datasourceId: string,
): SourceAccess {
  let level: DataLevel = "none";
  let native = false;
  for (const groupId of groupIds) {
    const whole = resolveGroupSourceAccess(grants, groupId, datasourceId);
    level = dataLevels.max(level, whole.level);
    if (whole.native) native = true;
  }
  return { level, native };
}

/**
 * Why a row policy does nothing for some people: another of their groups
 * gives the same table without one. Admin screens show this beside the policy.
 */
export function groupsLiftingPolicy(
  grants: readonly DataGrant[],
  policy: DataGrant,
  table: { tableId: string; schema: string | null },
): string[] {
  const lifting = new Set<string>();
  const groups = new Set(
    grants.filter((g) => g.datasourceId === policy.datasourceId).map((g) => g.groupId),
  );
  for (const groupId of groups) {
    if (groupId === policy.groupId) continue;
    const access = resolveTableAccess(grants, new Set([groupId]), policy.datasourceId, table);
    if (access.level !== "none" && access.rows === "all") lifting.add(groupId);
  }
  return [...lifting];
}
