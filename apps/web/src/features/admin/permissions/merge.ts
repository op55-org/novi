import {
  type ContentGrant,
  ContentGrantIndex,
  contentLevels,
  type DataGrant,
  DataGrantIndex,
  type DataScope,
  dataLevels,
  type Expr,
  groupGrantAt,
  resolveContentLevel,
  resolveGroupSourceAccess,
} from "@novi/core";
import { sameExpr } from "@novi/query";
import { type GrantMap, sameGrant } from "./draft.ts";
import { conditionChanges, conditionsOf, isPlainList, limitsAsMuch, policyOf } from "./rules.ts";

/**
 * One administrator's changes to grants put together with another's, from
 * the grants both began from.
 *
 * - A part only one of them changed is as they have it: a grant; and of a
 *   table's grant its level and its row policy, each condition apart where
 *   the policy is a plain list of them.
 * - A part both changed, to different things, is a `Clash`: the person
 *   chooses, and until then the result is not to be saved.
 * - So is what the two come to `together`, where it gives a group more
 *   somewhere than either version does: each left out a different
 *   condition, say, and none is left.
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
  | { kind: "together"; id: string; groupId: string; grants: readonly ClashingGrants<G>[] };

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

/** Says a clash, and which side of it was chosen; undefined for none yet. */
type Ask<G> = (clash: Clash<G>) => Side | undefined;

/** What the merge needs to know of a kind of grant. */
interface Kind<G> {
  /** A grant both changed, differently. */
  merge: (
    grants: Record<"base" | "mine" | "theirs", G | undefined>,
    key: string,
    ask: Ask<G>,
  ) => G | undefined;
  /** Whether a group's grants give it more somewhere than each of `others` does. */
  givesMore: (groupId: string, grants: readonly G[], others: readonly (readonly G[])[]) => boolean;
}

function mergeGrants<G extends { groupId: string }>(
  { base, mine, theirs, choices, isGone }: Versions<G>,
  kind: Kind<G>,
): Merged<G> {
  const held = new Map<string, G>();
  const clashes: Clash<G>[] = [];
  const unsettled = new Set<string>();
  const ask: Ask<G> = (clash) => {
    clashes.push(clash);
    const side = choices.get(clash.id);
    if (side === undefined) unsettled.add(clash.groupId);
    return side;
  };
  for (const key of new Set([...theirs.keys(), ...mine.keys()])) {
    const [was, own, other] = [base.get(key), mine.get(key), theirs.get(key)];
    const next =
      sameGrant(own, was) || sameGrant(own, other)
        ? other
        : sameGrant(other, was) || isGone((own ?? was ?? other)?.groupId ?? "")
          ? own
          : kind.merge({ base: was, mine: own, theirs: other }, key, ask);
    if (next !== undefined) held.set(key, next);
  }

  // Looked at once each part is settled: what a group is given is not known before.
  const keysOf = new Map<string, Set<string>>();
  for (const version of [held, mine, theirs]) {
    for (const [key, { groupId }] of version) {
      keysOf.set(groupId, (keysOf.get(groupId) ?? new Set()).add(key));
    }
  }
  for (const [groupId, keys] of keysOf) {
    if (unsettled.has(groupId) || isGone(groupId)) continue;
    const of = (version: GrantMap<G>) => [...keys].flatMap((key) => version.get(key) ?? []);
    const others = [of(mine), of(theirs)];
    if (others.some((other) => sameGrants(of(held), other))) continue;
    if (!kind.givesMore(groupId, of(held), others)) continue;
    const grants = [...keys].flatMap((key) => {
      const each = { mine: mine.get(key), theirs: theirs.get(key), both: held.get(key) };
      const same = sameGrant(each.mine, each.theirs) && sameGrant(each.mine, each.both);
      return same ? [] : [{ key, ...each }];
    });
    const side = ask({ kind: "together", id: `${groupId} together`, groupId, grants });
    if (side === "both") continue;
    for (const { key, ...each } of grants) {
      const chosen = each[side ?? "theirs"];
      if (chosen === undefined) held.delete(key);
      else held.set(key, chosen);
    }
  }
  return { held, clashes };
}

const sameGrants = <G>(a: readonly G[], b: readonly G[]) =>
  a.length === b.length && a.every((each, at) => sameGrant(each, b[at]));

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
    givesMore: (groupId, grants, others) => {
      const datasourceId = grants[0]?.datasourceId ?? "";
      const [own, ...rest] = [grants, ...others].map((each) => new DataGrantIndex(each));
      if (own === undefined) return false;
      const places = new Map<string, DataScope>();
      for (const { scope } of [grants, ...others].flat()) places.set(JSON.stringify(scope), scope);
      const at = (index: DataGrantIndex, scope: DataScope) =>
        groupGrantAt(
          index,
          groupId,
          datasourceId,
          scope,
          scope.kind === "table" ? schemaOf(scope.tableId) : null,
        );
      // SQL needs the whole source, which a narrower grant takes away and removing it gives back.
      const sql = (index: DataGrantIndex) => resolveGroupSourceAccess(index, groupId, datasourceId);
      const whole = sql(own);
      return (
        [...places.values()].some((scope) =>
          rest.every((other) => !givesAtMost(at(own, scope), at(other, scope))),
        ) ||
        rest.every((other) => {
          const { level, native } = sql(other);
          return !dataLevels.allows(level, whole.level) || (whole.native && !native);
        })
      );
    },
  });
}

/** Whether a grant gives no more than another, on the place both decide. */
function givesAtMost(grant: DataGrant | undefined, other: DataGrant | undefined): boolean {
  if (grant === undefined || grant.level === "none") return true;
  if (other === undefined || !dataLevels.allows(other.level, grant.level)) return false;
  return limitsAsMuch(grant.rowPolicy, other.rowPolicy);
}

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
    givesMore: (groupId, grants, others) => {
      const group = new Set([groupId]);
      const [own, ...rest] = [grants, ...others].map((each) => new ContentGrantIndex(each));
      if (own === undefined) return false;
      const places = new Set([grants, ...others].flat().map((grant) => grant.collectionId));
      return [...places].some((id) => {
        const at = (index: ContentGrantIndex) => resolveContentLevel(index, group, pathOf(id));
        return rest.every((other) => !contentLevels.allows(at(other), at(own)));
      });
    },
  });
}
