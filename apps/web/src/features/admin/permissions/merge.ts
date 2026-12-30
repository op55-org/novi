import {
  type ContentGrant,
  ContentGrantIndex,
  contentLevels,
  type DataGrant,
  DataGrantIndex,
  type DataScope,
  dataLevels,
  decidingTables,
  EVERYONE_GROUP_ID,
  type Expr,
  resolveContentLevel,
  resolveSourceAccess,
  resolveTableAccess,
  type SourceAccess,
  type TableAccess,
} from "@novi/core";
import { sameExpr } from "@novi/query";
import { contentKey, dataKey, type GrantMap, sameGrant } from "./draft.ts";
import { conditionChanges, conditionsOf, givesAtMost, isPlainList, policyOf } from "./rules.ts";

/**
 * One administrator's changes to grants put together with another's, from
 * the grants both began from.
 *
 * - A part only one of them changed is as they have it: a grant; and of a
 *   table's grant its level and its row policy, each condition apart where
 *   the policy is a plain list of them.
 * - A part both changed, to different things, is a `Clash`: the person
 *   chooses, and until then the result is not to be saved.
 * - So is what the two come to `together`, where it gives a group's people
 *   more somewhere than either version does: each left out a different
 *   condition, say, and none is left. Everyone is in the group Everyone, so
 *   what a group's people get is its grants and Everyone's, as the server
 *   combines them. Two other groups are not judged as a pair: who is in
 *   both is not known here, and access for one beside access for another is
 *   what each administrator meant.
 */

/** Whose version of a clash stands; `both` only of what two versions come to together. */
export type Side = "mine" | "theirs" | "both";

/** A group's grant on one place as each version has it; undefined where it has none. */
export interface ClashingGrants<G> {
  key: string;
  mine: G | undefined;
  theirs: G | undefined;
  both: G | undefined;
}

/** Something each version has its own of. */
export type OfEach<V> = Readonly<Record<Side, V>>;

/** What the people of a group get on a place, or of SQL on the whole source, by each version. */
export type Reach = { groupId: string } & (
  | { on: DataScope; gets: OfEach<TableAccess> }
  | { on: "sql"; gets: OfEach<SourceAccess> }
);

interface On<G> {
  /** The same for the same clash, however often the merge is made. */
  id: string;
  groupId: string;
  /** The grant it is on, for its place: mine, or theirs where mine is gone. */
  grant: G;
}

export type Clash<G> =
  /** One removed the grant, or closed the table, and the other changed it; or both set it apart. */
  | (On<G> & { kind: "grant"; mine: G | undefined; theirs: G | undefined })
  | (On<G> & { kind: "level"; mine: G; theirs: G })
  /** The whole policy, where one is not a plain list. */
  | (On<G> & { kind: "policy"; mine: Expr | undefined; theirs: Expr | undefined })
  /** One condition, `was` before; undefined for whoever removed it. */
  | (On<G> & { kind: "condition"; was: Expr; mine: Expr | undefined; theirs: Expr | undefined })
  | {
      kind: "together";
      id: string;
      /** Whose people get more. */
      groupIds: readonly string[];
      /** The grants chosen between: of these groups, and of Everyone where what it has is why. */
      grants: readonly ClashingGrants<G>[];
      /** Where the grants alone do not say it, what the groups' people get of them and Everyone's. */
      reach: readonly Reach[];
    };

export interface Merged<G> {
  /** What the two come to with the choices made; as theirs where one is still to be made. */
  held: GrantMap<G>;
  /** Everything there is to choose, chosen or not. */
  clashes: readonly Clash<G>[];
}

/** The three versions a merge is made of, and what the person has chosen so far, by a clash's id. */
export interface Versions<G> {
  base: GrantMap<G>;
  mine: GrantMap<G>;
  theirs: GrantMap<G>;
  choices: ReadonlyMap<string, Side>;
  /** Whether a group is gone from theirs: my changes for it stay as they are, to be told. */
  isGone: (groupId: string) => boolean;
}

/** Says a clash in one grant, and which side of it was chosen; undefined for none yet. */
type Ask<G> = (clash: Exclude<Clash<G>, { kind: "together" }>) => Side | undefined;

/** What the merge needs to know of a kind of grant. */
interface Kind<G> {
  /** A grant both changed, differently. */
  merge: (
    grants: Record<"base" | "mine" | "theirs", G | undefined>,
    key: string,
    ask: Ask<G>,
  ) => G | undefined;
  /** Compares three versions of the grants: made once for judging every group. */
  judge: (versions: OfEach<GrantMap<G>>) => (groupId: string) => Broader | null;
}

/** Where what both versions come to gives a group's people more than each does. */
interface Broader {
  /** The keys that decide there, by any version, of the group's grants and of Everyone's. */
  keys: ReadonlySet<string>;
  reach: readonly Reach[];
  /** What it gives there, as text: the same for the same. */
  given: string;
}

function mergeGrants<G extends { groupId: string }>(
  { base, mine, theirs, choices, isGone }: Versions<G>,
  kind: Kind<G>,
): Merged<G> {
  const held = new Map<string, G>();
  const clashes: Clash<G>[] = [];
  const unsettled = new Set<string>();
  const ask = (clash: Clash<G>): Side | undefined => {
    clashes.push(clash);
    return choices.get(clash.id);
  };
  const askPart: Ask<G> = (clash) => {
    const side = ask(clash);
    if (side === undefined) unsettled.add(clash.groupId);
    return side;
  };
  const keysOf = new Map<string, string[]>();
  for (const key of new Set([...theirs.keys(), ...mine.keys()])) {
    const [was, own, other] = [base.get(key), mine.get(key), theirs.get(key)];
    const groupId = (own ?? other)?.groupId ?? "";
    keysOf.set(groupId, [...(keysOf.get(groupId) ?? []), key]);
    const next =
      sameGrant(own, was) || sameGrant(own, other)
        ? other
        : sameGrant(other, was) || isGone(groupId)
          ? own
          : kind.merge({ base: was, mine: own, theirs: other }, key, askPart);
    if (next !== undefined) held.set(key, next);
  }

  // Looked at once each part is settled: what a group is given is not known before. What every group
  // gets depends on Everyone's.
  const isSettled = (id: string) => !unsettled.has(id) && !unsettled.has(EVERYONE_GROUP_ID);
  const isAs = (groupId: string, version: GrantMap<G>) =>
    (keysOf.get(groupId) ?? []).every((key) => sameGrant(held.get(key), version.get(key)));
  const judge = kind.judge({ mine, theirs, both: held });
  // One grant is chosen once: groups that get more by the same grant of Everyone's are asked together.
  const asked: { keys: Set<string>; found: (Broader & { groupId: string })[] }[] = [];
  for (const groupId of keysOf.keys()) {
    if (!isSettled(groupId) || isGone(groupId)) continue;
    if ([mine, theirs].some((each) => isAs(groupId, each) && isAs(EVERYONE_GROUP_ID, each)))
      continue;
    const more = judge(groupId);
    if (more === null) continue;
    const shared = asked.filter(({ keys }) => [...more.keys].some((key) => keys.has(key)));
    const joined = {
      keys: new Set([...shared.flatMap(({ keys }) => [...keys]), ...more.keys]),
      found: [...shared.flatMap(({ found }) => found), { groupId, ...more }],
    };
    asked.splice(0, asked.length, ...asked.filter((one) => !shared.includes(one)), joined);
  }
  for (const { keys, found } of asked) {
    const grants = [...keys].flatMap((key) => {
      const each = { mine: mine.get(key), theirs: theirs.get(key), both: held.get(key) };
      return sameGrant(each.mine, each.theirs) ? [] : [{ key, ...each }];
    });
    const side = ask({
      kind: "together",
      // By what is given too: more of it, once another part is chosen otherwise, is asked anew.
      id: `together ${JSON.stringify([grants.map(({ key }) => key), found.map(({ given }) => given)])}`,
      groupIds: found.map(({ groupId }) => groupId),
      grants,
      reach: found.flatMap(({ reach }) => reach),
    });
    if (side === "both") continue;
    for (const { key, ...each } of grants) {
      const one = each[side ?? "theirs"];
      if (one === undefined) held.delete(key);
      else held.set(key, one);
    }
  }
  return { held, clashes };
}

/** The chosen of two versions; theirs until one is chosen, which nothing saves. */
const chosen = <V>(side: Side | undefined, mine: V, theirs: V): V =>
  side === "mine" ? mine : theirs;

// ---------------------------------------------------------------------------
// Data grants
// ---------------------------------------------------------------------------

/** Merges data grants. `schemaOf` is the schema a table is in, for what decides on it. */
export function mergeDataGrants(
  versions: Versions<DataGrant>,
  schemaOf: (tableId: string) => string | null,
): Merged<DataGrant> {
  return mergeGrants(versions, {
    merge: mergeDataGrant,
    judge: (compared) => {
      const each = <V>(of: (index: DataGrantIndex) => V): OfEach<V> => ({
        mine: of(index.mine),
        theirs: of(index.theirs),
        both: of(index.both),
      });
      const index: OfEach<DataGrantIndex> = {
        mine: new DataGrantIndex([...compared.mine.values()]),
        theirs: new DataGrantIndex([...compared.theirs.values()]),
        both: new DataGrantIndex([...compared.both.values()]),
      };
      const datasourceId =
        [...compared.mine.values(), ...compared.theirs.values()][0]?.datasourceId ?? "";
      return (groupId) => judgeData(groupId, datasourceId, compared, each, schemaOf);
    },
  });
}

/** What a group's people get by each version, with Everyone's grants, where both give more than each. */
function judgeData(
  groupId: string,
  datasourceId: string,
  compared: OfEach<GrantMap<DataGrant>>,
  each: <V>(of: (index: DataGrantIndex) => V) => OfEach<V>,
  schemaOf: (tableId: string) => string | null,
): Broader | null {
  const own = new Set([groupId]);
  const everyone = new Set([EVERYONE_GROUP_ID]);
  const people = new Set([groupId, EVERYONE_GROUP_ID]);
  const grants = Object.values(
    each((index) => [...people].flatMap((id) => index.ofGroup(id, datasourceId))),
  ).flat();
  const tables = new Map(
    grants.flatMap(({ scope }) =>
      scope.kind === "table" ? [[scope.tableId, schemaOf(scope.tableId)] as const] : [],
    ),
  );
  const keys = new Set<string>();
  const reach: Reach[] = [];
  const given: unknown[] = [];
  // Of the tables no grant names, those of a schema and the rest always count: more may come.
  const places = { tables, schemas: new Map(), tableCount: Number.POSITIVE_INFINITY };
  for (const table of decidingTables(grants, datasourceId, places)) {
    const get = (ids: ReadonlySet<string>) =>
      each((index) => resolveTableAccess(index, ids, datasourceId, table));
    const gets = get(people);
    if (givesAtMost(gets.both, gets.mine) || givesAtMost(gets.both, gets.theirs)) continue;
    const alone = get(own);
    // What everyone gets is asked of the group Everyone, not of each other one too.
    if (groupId !== EVERYONE_GROUP_ID && givesAtMost(gets.both, get(everyone).both)) continue;
    const { schema } = table;
    const on: DataScope = tables.has(table.tableId)
      ? { kind: "table", tableId: table.tableId }
      : schema === null
        ? { kind: "source" }
        : { kind: "schema", schema };
    given.push([on, gets.both]);
    if (!sameGrant(gets, alone)) reach.push({ groupId, on, gets });
    const scopes: DataScope[] = [on];
    if (on.kind === "table" && schema !== null) scopes.push({ kind: "schema", schema });
    if (on.kind !== "source") scopes.push({ kind: "source" });
    for (const id of people) {
      for (const scope of scopes) {
        const key = dataKey({ groupId: id, scope });
        keys.add(key);
        // One that every version has decides there: nothing wider does.
        if (Object.values(compared).every((version) => version.has(key))) break;
      }
    }
  }
  // SQL needs the whole source, which a narrower grant takes away and removing it gives back.
  const sql = each((index) => resolveSourceAccess(index, people, datasourceId));
  const everyones = each((index) => resolveSourceAccess(index, everyone, datasourceId)).both;
  const moreSql = [sql.mine, sql.theirs].every((other) => !sqlAtMost(sql.both, other));
  if (moreSql && (groupId === EVERYONE_GROUP_ID || !sqlAtMost(sql.both, everyones))) {
    given.push(["sql", sql.both]);
    reach.push({ groupId, on: "sql", gets: sql });
    for (const { groupId: id, scope } of grants) keys.add(dataKey({ groupId: id, scope }));
  }
  return given.length === 0 ? null : { keys, reach, given: JSON.stringify([groupId, given]) };
}

const sqlAtMost = (access: SourceAccess, other: SourceAccess): boolean =>
  dataLevels.allows(other.level, access.level) && (!access.native || other.native);

const mergeDataGrant: Kind<DataGrant>["merge"] = ({ base, mine, theirs }, key, ask) => {
  const grant = mine ?? theirs ?? base;
  if (grant === undefined) return undefined;
  const on = { groupId: grant.groupId, grant };
  // A table's grant alone has parts; one that closes the table has no rows left to put together.
  if (
    mine === undefined ||
    theirs === undefined ||
    grant.scope.kind !== "table" ||
    (mine.level === "none") !== (theirs.level === "none")
  ) {
    return chosen(ask({ ...on, kind: "grant", id: `${key} grant`, mine, theirs }), mine, theirs);
  }
  const level =
    mine.level === theirs.level || mine.level === base?.level
      ? theirs
      : theirs.level === base?.level
        ? mine
        : chosen(
            ask({
              ...on,
              kind: "level",
              id: `${key} level`,
              mine: { ...mine, rowPolicy: undefined },
              theirs: { ...theirs, rowPolicy: undefined },
            }),
            mine,
            theirs,
          );
  const { rowPolicy: _, ...merged } = level;
  const rowPolicy = mergePolicy(
    { base: base?.rowPolicy, mine: mine.rowPolicy, theirs: theirs.rowPolicy },
    (clash) => ask({ ...on, ...clash, id: `${key} ${clash.id}` }),
  );
  return rowPolicy === undefined ? merged : { ...merged, rowPolicy };
};

type PolicyClash =
  | { kind: "policy"; id: string; mine: Expr | undefined; theirs: Expr | undefined }
  | {
      kind: "condition";
      id: string;
      was: Expr;
      mine: Expr | undefined;
      theirs: Expr | undefined;
    };

function mergePolicy(
  { base, mine, theirs }: Record<"base" | "mine" | "theirs", Expr | undefined>,
  ask: (clash: PolicyClash) => Side | undefined,
): Expr | undefined {
  if (sameExpr(mine, base) || sameExpr(mine, theirs)) return theirs;
  if (sameExpr(theirs, base)) return mine;
  if (![base, mine, theirs].every(isPlainList)) {
    return chosen(ask({ kind: "policy", id: "policy", mine, theirs }), mine, theirs);
  }
  const before = conditionsOf(base).filter(
    (each, at, all) => all.findIndex((one) => sameExpr(one, each)) === at,
  );
  const own = conditionChanges(before, conditionsOf(mine));
  const other = conditionChanges(before, conditionsOf(theirs));
  const next: Expr[] = [];
  const add = (condition: Expr | undefined) => {
    if (condition && !next.some((each) => sameExpr(each, condition))) next.push(condition);
  };
  for (const [at, was] of before.entries()) {
    const [mineIs, theirsIs] = [own.changed.get(at), other.changed.get(at)];
    if (!own.changed.has(at)) add(other.changed.has(at) ? theirsIs : was);
    else if (!other.changed.has(at) || sameExpr(mineIs, theirsIs)) add(mineIs);
    else {
      const id = `condition ${JSON.stringify(was)}`;
      const side = ask({ kind: "condition", id, was, mine: mineIs, theirs: theirsIs });
      add(chosen(side, mineIs, theirsIs));
    }
  }
  for (const condition of [...other.added, ...own.added]) add(condition);
  return policyOf(next);
}

// ---------------------------------------------------------------------------
// Content grants
// ---------------------------------------------------------------------------

/** Merges content grants. `pathOf` is a collection's id and those above it, nearest first. */
export function mergeContentGrants(
  versions: Versions<ContentGrant>,
  pathOf: (collectionId: string) => readonly string[],
): Merged<ContentGrant> {
  return mergeGrants(versions, {
    merge: ({ base, mine, theirs }, key, ask) => {
      const grant = mine ?? theirs ?? base;
      if (grant === undefined) return undefined;
      const { groupId } = grant;
      const side = ask({ kind: "grant", id: `${key} grant`, groupId, grant, mine, theirs });
      return chosen(side, mine, theirs);
    },
    judge: (compared) => {
      const index: OfEach<ContentGrantIndex> = {
        mine: new ContentGrantIndex([...compared.mine.values()]),
        theirs: new ContentGrantIndex([...compared.theirs.values()]),
        both: new ContentGrantIndex([...compared.both.values()]),
      };
      const collections = new Set(
        Object.values(compared).flatMap((version) =>
          [...version.values()].map((grant) => grant.collectionId),
        ),
      );
      return (groupId) => {
        const people = new Set([groupId, EVERYONE_GROUP_ID]);
        const keys = new Set<string>();
        const given: unknown[] = [];
        for (const id of collections) {
          const path = pathOf(id);
          const at = (side: Side) => resolveContentLevel(index[side], people, path);
          const level = at("both");
          if ([at("mine"), at("theirs")].some((other) => contentLevels.allows(other, level)))
            continue;
          // As of a table: Everyone's is asked of Everyone.
          const everyones = resolveContentLevel(index.both, new Set([EVERYONE_GROUP_ID]), path);
          if (groupId !== EVERYONE_GROUP_ID && contentLevels.allows(everyones, level)) continue;
          given.push([id, level]);
          for (const collectionId of path) {
            for (const each of people) keys.add(contentKey({ groupId: each, collectionId }));
          }
        }
        if (given.length === 0) return null;
        return { keys, reach: [], given: JSON.stringify([groupId, given]) };
      };
    },
  });
}
