import {
  type DataGrant,
  EVERYONE_GROUP_ID,
  type GroupSourceAccess,
  resolveGroupSourceAccess,
} from "@novi/core";
import { t } from "../../../i18n/index.ts";
import { type SourceChoice, sourceChoiceOf } from "./draft.ts";
import { sourceChoiceWords, sqlWords } from "./words.ts";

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
  grants: readonly DataGrant[],
  { group, source, everyone }: SqlLineNames,
): string | null {
  const choiceOf = (groupId: string) =>
    sourceChoiceOf(
      grants.find(
        (grant) =>
          grant.groupId === groupId &&
          grant.datasourceId === source.id &&
          grant.scope.kind === "source",
      ),
    );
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
