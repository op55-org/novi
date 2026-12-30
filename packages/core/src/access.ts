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
 * Personal collections are not resolved here: they are their owner's. Pass a
 * `ContentGrantIndex` to decide many paths.
 */
export function resolveContentLevel(
  grants: readonly ContentGrant[] | ContentGrantIndex,
  groupIds: ReadonlySet<string>,
  path: readonly string[],
): ContentLevel {
  let level: ContentLevel = "none";
  for (const [groupId, own] of nearestLevels(grants, path)) {
    if (groupIds.has(groupId)) level = contentLevels.max(level, own);
  }
  return level;
}

/** Each group's level on a path: what the nearest collection with a grant to it gives. */
function nearestLevels(
  grants: readonly ContentGrant[] | ContentGrantIndex,
  path: readonly string[],
): ReadonlyMap<string, ContentLevel> {
  const index = grants instanceof ContentGrantIndex ? grants : new ContentGrantIndex(grants);
  const decided = new Map<string, ContentLevel>();
  for (const collectionId of path) {
    for (const grant of index.on(collectionId)) {
      if (!decided.has(grant.groupId)) decided.set(grant.groupId, grant.level);
    }
  }
  return decided;
}

/**
 * Content grants by the collection they are on, made once for deciding
 * many paths against the same grants: deciding a path then reads the
 * grants on its collections alone, never every grant.
 */
export class ContentGrantIndex {
  /** What it was made of. */
  readonly grants: readonly ContentGrant[];
  readonly #byCollection = new Map<string, ContentGrant[]>();
  /** How many grants deciding has read so far: what a caller may hold to what it decided. */
  reads = 0;

  constructor(grants: readonly ContentGrant[]) {
    this.grants = grants;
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
  return [...nearestLevels(grants, path)].flatMap(([groupId, level]) =>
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

/** The grants on one place: the one given to a group. */
type OnPlace = Pick<ReadonlyMap<string, DataGrant>, "get">;

/** Where a grant is, and whom it is given to. */
export type GrantPlace = Pick<DataGrant, "groupId" | "datasourceId" | "scope">;

/** What the rules look grants up in. */
interface GrantLookup {
  /** The grants on exactly this source, schema, or table. */
  on(datasourceId: string, scope: DataScope): OnPlace;
  /** How many of a group's grants in a data source, on its schemas and tables, give each level (`gives`). */
  narrower(groupId: string, datasourceId: string): Readonly<Record<DataLevel, number>>;
}

/** What a grant on a schema or table gives towards the whole source: with a row policy, nothing. */
const gives = (grant: DataGrant): DataLevel =>
  grant.rowPolicy === undefined ? grant.level : "none";

/** The grants on one data source, by where in it they are and by group. */
interface SourceGrants {
  whole: Map<string, DataGrant>;
  schemas: Map<string, Map<string, DataGrant>>;
  tables: Map<string, Map<string, DataGrant>>;
  ofGroup: Map<string, DataGrant[]>;
  narrower: Map<string, Record<DataLevel, number>>;
}

const NO_GRANTS: ReadonlyMap<string, DataGrant> = new Map();
const noneNarrower = (): Record<DataLevel, number> => ({ none: 0, view: 0, query: 0 });

/**
 * Data grants by where they are and whom they are given to, made once for
 * deciding many tables or groups against the same grants: a decision then
 * looks at the grants on its place alone, never at every grant. It is the
 * grants as they were when it was made, so whoever reads grants again makes
 * another.
 */
export class DataGrantIndex implements GrantLookup {
  /** What it was made of. */
  readonly grants: readonly DataGrant[];
  readonly #sources = new Map<string, SourceGrants>();

  constructor(grants: readonly DataGrant[]) {
    this.grants = grants;
    for (const grant of grants) {
      const { datasourceId, groupId, scope } = grant;
      const source = entry(this.#sources, datasourceId, () => ({
        whole: new Map(),
        schemas: new Map(),
        tables: new Map(),
        ofGroup: new Map(),
        narrower: new Map(),
      }));
      entry(source.ofGroup, groupId, () => []).push(grant);
      if (scope.kind !== "source") {
        entry(source.narrower, groupId, noneNarrower)[gives(grant)] += 1;
      }
      const place =
        scope.kind === "source"
          ? source.whole
          : scope.kind === "schema"
            ? entry(source.schemas, scope.schema, () => new Map())
            : entry(source.tables, scope.tableId, () => new Map());
      // A group has one grant on a place; were there two, the first would count.
      if (!place.has(groupId)) place.set(groupId, grant);
    }
  }

  /** The grants on exactly this source, schema, or table, by the group each is given to. */
  on(datasourceId: string, scope: DataScope): ReadonlyMap<string, DataGrant> {
    const source = this.#sources.get(datasourceId);
    const place =
      scope.kind === "source"
        ? source?.whole
        : scope.kind === "schema"
          ? source?.schemas.get(scope.schema)
          : source?.tables.get(scope.tableId);
    return place ?? NO_GRANTS;
  }

  narrower(groupId: string, datasourceId: string): Readonly<Record<DataLevel, number>> {
    return this.#sources.get(datasourceId)?.narrower.get(groupId) ?? noneNarrower();
  }

  /** A group's grants on a data source and in it. */
  ofGroup(groupId: string, datasourceId: string): readonly DataGrant[] {
    return this.#sources.get(datasourceId)?.ofGroup.get(groupId) ?? [];
  }
}

/** The value at `key`, made and kept when there is none. */
function entry<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const held = map.get(key);
  if (held !== undefined) return held;
  const made = make();
  map.set(key, made);
  return made;
}

/** Data grants as the rules take them. Pass an index to decide many tables or groups. */
export type DataGrants = readonly DataGrant[] | DataGrantIndex;

const indexed = (grants: DataGrants): DataGrantIndex =>
  grants instanceof DataGrantIndex ? grants : new DataGrantIndex(grants);

/**
 * The grants that cover a place, the most specific first: those on the
 * table, on its schema, and on the source. `schema` is the table's, for a
 * table.
 */
function covering<Held extends OnPlace>(
  grants: { on(datasourceId: string, scope: DataScope): Held },
  datasourceId: string,
  scope: DataScope,
  schema: string | null,
): readonly Held[] {
  const places: DataScope[] = [scope];
  if (scope.kind === "table" && schema !== null) places.push({ kind: "schema", schema });
  if (scope.kind !== "source") places.push({ kind: "source" });
  return places.map((place) => grants.on(datasourceId, place));
}

/** A table, and the schema it is in. */
interface PlacedTable {
  tableId: string;
  schema: string | null;
}

const coveringTable = <Held extends OnPlace>(
  grants: { on(datasourceId: string, scope: DataScope): Held },
  datasourceId: string,
  { tableId, schema }: PlacedTable,
): readonly Held[] => covering(grants, datasourceId, { kind: "table", tableId }, schema);

/** The grant that decides a group's access to a place: the most specific that covers it. */
function decidingGrant(places: readonly OnPlace[], groupId: string): DataGrant | undefined {
  for (const grants of places) {
    const grant = grants.get(groupId);
    if (grant) return grant;
  }
  return undefined;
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
  grants: DataGrants,
  groupIds: ReadonlySet<string>,
  datasourceId: string,
  table: PlacedTable,
): TableAccess {
  return accessOver(coveringTable(indexed(grants), datasourceId, table), groupIds);
}

/** `resolveTableAccess`, over the grants that cover the table. */
function accessOver(places: readonly OnPlace[], groupIds: Iterable<string>): TableAccess {
  let level: DataLevel = "none";
  let unrestricted = false;
  const policies: Expr[] = [];
  for (const groupId of groupIds) {
    const best = decidingGrant(places, groupId);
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
  grants: DataGrants,
  groupId: string,
  datasourceId: string,
  scope: Exclude<DataScope, { kind: "source" }>,
  /** The table's schema, for a table. */
  schema: string | null,
): DataLevel {
  const wider: DataScope =
    scope.kind === "table" && schema !== null ? { kind: "schema", schema } : { kind: "source" };
  return groupGrantAt(grants, groupId, datasourceId, wider, null)?.level ?? "none";
}

/**
 * Whether a group's grant on a schema or a table changes nothing now: it
 * has no row policy, and the group's wider grants give the same level
 * without it. It still matters later, since it keeps its level when a
 * wider grant changes; the admin screens mark it, and never drop it.
 */
export function grantChangesNothing(
  grants: DataGrants,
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
  grants: DataGrants,
  groupId: string,
  datasourceId: string,
  scope: DataScope,
  /** The table's schema, for a table. */
  schema: string | null,
): DataGrant | undefined {
  return decidingGrant(covering(indexed(grants), datasourceId, scope, schema), groupId);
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
 * A group's overlap in a list of every group's that shares someone, which
 * says each id once: the others are places in that list. Hundreds of groups
 * that share people overlap in every pair, and a pair is then a few
 * characters, not an id.
 */
export interface ListedOverlap {
  groupId: string;
  /** Where the groups that hold every member of this one are in the list, in its order. */
  within: readonly number[];
  /** Where those that hold some of its members, not all, are. */
  sharing: readonly number[];
}

/** One group's overlap out of the list of them all; undefined for a group that shares nobody. */
export function overlapOf(
  overlaps: readonly ListedOverlap[],
  groupId: string,
): GroupOverlap | undefined {
  const listed = overlaps.find((each) => each.groupId === groupId);
  if (listed === undefined) return undefined;
  const ids = (places: readonly number[]) =>
    places.flatMap((place) => overlaps[place]?.groupId ?? []);
  return { groupId, within: ids(listed.within), sharing: ids(listed.sharing) };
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

/** A change to one group's grant on one place: where, and what it held there before, if anything. */
export interface DataGrantChange {
  place: GrantPlace;
  before: DataGrant | undefined;
}

/** The grants as they were before a change was made to them. */
function beforeChange(grants: GrantLookup, { place, before }: DataGrantChange): GrantLookup {
  const at = scopeText(place.scope);
  const after = grants.on(place.datasourceId, place.scope);
  const there: OnPlace = {
    get: (groupId) => (groupId === place.groupId ? before : after.get(groupId)),
  };
  return {
    on: (datasourceId, scope) =>
      datasourceId === place.datasourceId && scopeText(scope) === at
        ? there
        : grants.on(datasourceId, scope),
    narrower(groupId, datasourceId) {
      const own = grants.narrower(groupId, datasourceId);
      if (groupId !== place.groupId || datasourceId !== place.datasourceId) return own;
      if (place.scope.kind === "source") return own;
      const count = { ...own };
      const now = after.get(groupId);
      if (now) count[gives(now)] -= 1;
      if (before) count[gives(before)] += 1;
      return count;
    },
  };
}

/** A scope as text that is another's only when they are the same. */
const scopeText = (scope: DataScope): string =>
  scope.kind === "source"
    ? "source"
    : scope.kind === "schema"
      ? `schema ${scope.schema}`
      : `table ${scope.tableId}`;

/** A source's tables by their id and their schema, for going over those of one place alone. */
export class PlacedTables {
  readonly #all: readonly PlacedTable[];
  readonly #byId = new Map<string, PlacedTable>();
  readonly #bySchema = new Map<string, PlacedTable[]>();

  constructor(tables: readonly PlacedTable[]) {
    this.#all = tables;
    for (const table of tables) {
      this.#byId.set(table.tableId, table);
      if (table.schema !== null) entry(this.#bySchema, table.schema, () => []).push(table);
    }
  }

  /** The tables a grant on `scope` covers. */
  in(scope: DataScope): readonly PlacedTable[] {
    if (scope.kind === "source") return this.#all;
    if (scope.kind === "schema") return this.#bySchema.get(scope.schema) ?? [];
    const table = this.#byId.get(scope.tableId);
    return table ? [table] : [];
  }
}

/**
 * What a change to one of a group's grants does to the people in that group
 * (see `GrantChangeEffect`); `after` are the source's grants with the
 * change made. It looks at the tables the changed place holds and the grants
 * on them, however many others the group or the source has.
 * A person's access is the most permissive of their groups', so a member
 * also in another group is unaffected when that group alone with this one
 * gives them the same before and after; their other groups, whose grants do
 * not change, add the same either way. `tables` are the source's tables, or
 * the ones `decidingTables` gives for the grants before and after together
 * (more grants there change no answer, so one list serves many changes);
 * `overlap` is the group's, from the server (Everyone holds every group's
 * members).
 */
export function grantChangeEffect(
  after: DataGrantIndex,
  change: DataGrantChange,
  tables: PlacedTables,
  overlap: GroupOverlap | undefined,
): GrantChangeEffect {
  const { groupId, datasourceId, scope } = change.place;
  const within = [
    ...(groupId === EVERYONE_GROUP_ID ? [] : [EVERYONE_GROUP_ID]),
    ...(overlap?.within ?? []),
  ].filter((other) => other !== groupId);
  const sharing = (overlap?.sharing ?? []).filter((other) => other !== groupId);
  const before = beforeChange(after, change);
  // A table the changed place does not hold is decided by the same grants before and after.
  const touched = tables.in(scope).map((table) => ({
    was: coveringTable(before, datasourceId, table),
    is: coveringTable(after, datasourceId, table),
  }));
  /** Whether those in all of `groupIds` have the same access before and after, on the source and on every table. */
  const same = (...groupIds: string[]): boolean => {
    const was = sourceAccessOver(before, groupIds, datasourceId);
    const is = sourceAccessOver(after, groupIds, datasourceId);
    if (was.level !== is.level || was.native !== is.native) return false;
    return touched.every((table) => {
      const one = accessOver(table.was, groupIds);
      const two = accessOver(table.is, groupIds);
      return one.level === two.level && JSON.stringify(one.rows) === JSON.stringify(two.rows);
    });
  };
  if (same(groupId)) return { kind: "own" };
  const whole = within.find((other) => same(groupId, other));
  if (whole !== undefined) return { kind: "nothing", groupId: whole };
  const some = sharing.filter((other) => same(groupId, other));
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
  grants: DataGrantIndex,
  groupIds: ReadonlySet<string>,
  datasourceId: string,
  table: PlacedTable,
): ExplainedTableAccess {
  const places = coveringTable(grants, datasourceId, table);
  const access = accessOver(places, groupIds);
  const levelBy: string[] = [];
  const rowsBy: string[] = [];
  if (access.level === "none") return { ...access, levelBy, rowsBy };
  for (const groupId of groupIds) {
    const own = accessOver(places, [groupId]);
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
  grants: DataGrants,
  groupId: string,
  datasourceId: string,
): GroupSourceAccess {
  const index = indexed(grants);
  const source = index.on(datasourceId, { kind: "source" }).get(groupId);
  if (!source) return { level: "none", native: false, loweredBy: [] };
  const loweredBy = index
    .ofGroup(groupId, datasourceId)
    .filter(
      (grant) => grant.scope.kind !== "source" && !dataLevels.allows(gives(grant), source.level),
    );
  return { ...groupSourceAccess(index, groupId, datasourceId), loweredBy };
}

/** The level and SQL of `resolveGroupSourceAccess`: the least of what the group's grants there give. */
function groupSourceAccess(
  grants: GrantLookup,
  groupId: string,
  datasourceId: string,
): SourceAccess {
  const source = grants.on(datasourceId, { kind: "source" }).get(groupId);
  if (!source) return { level: "none", native: false };
  const narrower = grants.narrower(groupId, datasourceId);
  const level = DATA_LEVELS.find((each) => each === source.level || narrower[each] > 0) ?? "none";
  return { level, native: level === "query" && source.native === true };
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
  grants: DataGrants,
  groupIds: ReadonlySet<string>,
  datasourceId: string,
): SourceAccess {
  return sourceAccessOver(indexed(grants), groupIds, datasourceId);
}

function sourceAccessOver(
  grants: GrantLookup,
  groupIds: Iterable<string>,
  datasourceId: string,
): SourceAccess {
  let level: DataLevel = "none";
  let native = false;
  for (const groupId of groupIds) {
    const whole = groupSourceAccess(grants, groupId, datasourceId);
    level = dataLevels.max(level, whole.level);
    if (whole.native) native = true;
  }
  return { level, native };
}
