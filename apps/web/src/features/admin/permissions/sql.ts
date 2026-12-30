import {
  type DataGrant,
  type DataGrantIndex,
  type DataGrants,
  EVERYONE_GROUP_ID,
  type GroupSourceAccess,
  groupGrantAt,
  resolveGroupSourceAccess,
  resolveSourceAccess,
  type SourceAccess,
} from "@novi/core";
import { t } from "../../../i18n/index.ts";
import { type GrantChange, type SourceChoice, sourceChoiceOf } from "./draft.ts";
import { sourceChoiceWords, sqlWords } from "./words.ts";

/** What access to a whole source comes to in SQL: seeing questions written in it, and writing it. */
export type SqlAccess = "none" | "see" | "write";

export const sqlAccessOf = ({ level, native }: SourceAccess): SqlAccess =>
  level === "none" ? "none" : native ? "write" : "see";

const SQL_ACCESS: readonly SqlAccess[] = ["none", "see", "write"];

/** Whether one access to SQL gives no more than another. */
export const sqlAtMost = (access: SqlAccess, other: SqlAccess): boolean =>
  SQL_ACCESS.indexOf(access) <= SQL_ACCESS.indexOf(other);

/** What a group's people come to in SQL, and what they had. */
export interface SqlChange {
  was: SqlAccess;
  is: SqlAccess;
  /** Whether the group is now chosen to write SQL, and a narrower grant keeps that from it. */
  isKept: boolean;
}

/**
 * The groups whose changes give their people other access to SQL without
 * saying so, by the group's grants and Everyone's together: SQL needs the
 * whole source, so a change on one table can close it or open it again, and
 * a choice for the source says it alone only where the group has no
 * narrower grant. What comes of Everyone's grants is said of Everyone. A
 * group chosen to write SQL that a narrower grant keeps from it is among
 * them though nothing changes for its people.
 */
export function sqlChanges(
  saved: DataGrantIndex,
  proposed: DataGrantIndex,
  changes: readonly GrantChange<DataGrant>[],
  datasourceId: string,
): Map<string, SqlChange> {
  const of = (...groupIds: string[]) => {
    const get = (grants: DataGrantIndex) =>
      sqlAccessOf(resolveSourceAccess(grants, new Set(groupIds), datasourceId));
    return { was: get(saved), is: get(proposed) };
  };
  const everyones = of(EVERYONE_GROUP_ID);
  const said = new Map<string, SqlChange>();
  const places = changes.flatMap(({ before, after }) => {
    const grant = after ?? before;
    return grant ? [{ grant, after }] : [];
  });
  for (const groupId of new Set(places.map(({ grant }) => grant.groupId))) {
    const { was, is } = of(groupId, EVERYONE_GROUP_ID);
    const chosen = places.find(
      ({ grant }) => grant.groupId === groupId && grant.scope.kind === "source",
    );
    const isNarrowed = proposed
      .ofGroup(groupId, datasourceId)
      .some(({ scope }) => scope.kind !== "source");
    if (chosen && !isNarrowed) continue;
    const isEveryones =
      groupId !== EVERYONE_GROUP_ID &&
      everyones.is === is &&
      (everyones.was === was || sqlAtMost(was, is));
    const isKept = chosen?.after?.native === true && is !== "write";
    if (isKept || (was !== is && !isEveryones)) said.set(groupId, { was, is, isKept });
  }
  return said;
}

/**
 * The choice a group's sentence on a source shows: writing SQL only while
 * its own narrower grants (`own` is what they all come to) leave it that.
 */
export function shownChoice(choice: SourceChoice, own: GroupSourceAccess): SourceChoice {
  return choice === "native" && !own.native ? "query" : choice;
}

/** What the line is about, by the names it is said in. */
export interface SqlLineNames {
  group: { id: string; name: string };
  source: { id: string; name: string };
  /** The name of the group everyone is in. */
  everyone: string;
}

/**
 * The line under a group's sentence on a source, where the group's own
 * narrower grants keep from it some of the SQL its choice there gives:
 * writing it, or seeing questions written in it. Every person of the group
 * is in Everyone too, so what Everyone gives is not taken from them: the
 * line never says it is, and where nothing is left to say, it says what
 * they still have and which grant gives it. Null where the choice loses
 * nothing.
 */
export function sqlLine(
  grants: DataGrants,
  { group, source, everyone }: SqlLineNames,
): string | null {
  const choiceOf = (groupId: string) =>
    sourceChoiceOf(groupGrantAt(grants, groupId, source.id, { kind: "source" }, null));
  const choice = choiceOf(group.id);
  const own = resolveGroupSourceAccess(grants, group.id, source.id);
  const wider = resolveGroupSourceAccess(grants, EVERYONE_GROUP_ID, source.id);
  const writing = choice === "native" && !own.native;
  const seeing = choice !== "none" && own.level === "none";
  if (!writing && !seeing) return null;

  const hidden = seeing && wider.level === "none";
  if (writing && !wider.native) return takenWords(own, hidden);
  if (hidden) return sqlWords(own, source.name);
  const names = {
    grant: t("{group} {level} on {place}", {
      group: everyone,
      level: sourceChoiceWords(shownChoice(choiceOf(EVERYONE_GROUP_ID), wider)),
      place: source.name,
    }),
    group: group.name,
    wider: everyone,
  };
  return writing
    ? t("Can still write SQL: {grant}, and everyone in {group} is in {wider}.", names)
    : t(
        "Can still see questions written in SQL: {grant}, and everyone in {group} is in {wider}.",
        names,
      );
}

/**
 * What takes writing SQL from a group chosen to write it, and seeing
 * questions written in it too where they are `hidden`. A group lowered to
 * seeing saved questions still sees those: only a place it may not see at
 * all, or a row policy, hides them.
 */
function takenWords(own: GroupSourceAccess, hidden: boolean): string {
  const policy = own.level === "none" && !own.loweredBy.some((grant) => grant.level === "none");
  if (policy) {
    return hidden
      ? t("A row policy takes away writing SQL and seeing questions written in it.")
      : t("A row policy takes away writing SQL.");
  }
  return hidden
    ? t("Different access to a table takes away writing SQL and seeing questions written in it.")
    : t("Different access to a table takes away writing SQL.");
}
