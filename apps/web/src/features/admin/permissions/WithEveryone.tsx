import {
  type DataGrant,
  type DataGrantIndex,
  type DataScope,
  EVERYONE_GROUP_ID,
  resolveTableAccess,
  type TableAccess,
} from "@novi/core";
import { type ReactNode, useMemo } from "react";
import { joinNames } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import type { GrantChange } from "./draft.ts";
import type { EffectContext } from "./effects.tsx";
import { givesAtMost } from "./rules.ts";

/** What a group's people get on a place by their group's grants and Everyone's. */
interface Got {
  on: DataScope;
  access: TableAccess;
  groupIds: string[];
}

/** How many places are said under one change; the rest are counted. */
const SAID = 5;

/**
 * What people get by a change and another group's grants, where it is more
 * than either gives by itself, and than they got before: the level of one
 * and the rows of the other. Everyone is in Everyone, so a change to its
 * grants is joined with each other group's, and a change to theirs with
 * Everyone's.
 */
function gotWithEveryone(
  { datasourceId, grants, tables, schemaOf }: EffectContext,
  before: DataGrantIndex,
  { groupId, scope }: DataGrant,
  changes: readonly GrantChange<DataGrant>[],
): Got[] {
  const own = changes.flatMap(({ before, after }) => after ?? before ?? []);
  const isChanged = (id: string, table: { tableId: string; schema: string | null }) =>
    own.some(
      (grant) =>
        grant.groupId === id &&
        (grant.scope.kind === "source" ||
          (grant.scope.kind === "schema"
            ? grant.scope.schema === table.schema
            : grant.scope.tableId === table.tableId)),
    );
  const named = new Set(
    [...grants.grants, ...before.grants].flatMap((grant) =>
      grant.scope.kind === "table" ? [grant.scope.tableId] : [],
    ),
  );
  const isEveryones = groupId === EVERYONE_GROUP_ID;
  const groupIds = isEveryones
    ? [...new Set(grants.grants.map((grant) => grant.groupId))].filter((id) => id !== groupId)
    : [groupId];
  const found = new Map<string, Got>();
  for (const table of tables.in(scope)) {
    const get = (index: DataGrantIndex, ...ids: string[]) =>
      resolveTableAccess(index, new Set(ids), datasourceId, table);
    const everyones = get(grants, EVERYONE_GROUP_ID);
    for (const id of groupIds) {
      const access = get(grants, id, EVERYONE_GROUP_ID);
      if (givesAtMost(access, everyones) || givesAtMost(access, get(grants, id))) continue;
      if (givesAtMost(access, get(before, id, EVERYONE_GROUP_ID))) continue;
      // Said under the group's own change, where it has one here.
      if (isEveryones && isChanged(id, table)) continue;
      const schema = schemaOf(table.tableId) ?? table.schema;
      const on: DataScope = named.has(table.tableId)
        ? { kind: "table", tableId: table.tableId }
        : schema === null
          ? { kind: "source" }
          : { kind: "schema", schema };
      const key = JSON.stringify([on, access]);
      const got = found.get(key) ?? { on, access, groupIds: [] };
      got.groupIds.push(id);
      found.set(key, got);
    }
  }
  return [...found.values()];
}

/** The lines under a change in the list before saving that say what `gotWithEveryone` finds. */
export function WithEveryone({
  effects,
  before,
  change,
  changes,
  words,
}: {
  effects: EffectContext;
  /** The grants as they are saved. */
  before: DataGrantIndex;
  /** The grant changed, as it is or was. */
  change: DataGrant;
  changes: readonly GrantChange<DataGrant>[];
  /** What a group, or several by their names, get on a place. */
  words: (names: string, on: DataScope, access: TableAccess) => ReactNode;
}) {
  const got = useMemo(
    () => gotWithEveryone(effects, before, change, changes),
    [effects, before, change, changes],
  );
  if (got.length === 0) return null;
  return (
    <>
      {got.slice(0, SAID).map(({ on, access, groupIds }) => (
        <span key={JSON.stringify([on, access])} className="perm-review__more">
          {tRich("With Everyone's access, {effect}.", {
            effect: words(joinNames(groupIds.map(effects.groupName)), on, access),
          })}
        </span>
      ))}
      {got.length > SAID ? (
        <span className="perm-review__more">
          {t("The same on {count} more places.", { count: got.length - SAID })}
        </span>
      ) : null}
    </>
  );
}
