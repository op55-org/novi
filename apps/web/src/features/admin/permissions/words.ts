import type { ContentLevel, DataGrant, DataLevel, SourceAccess } from "@novi/core";
import { t } from "../../../i18n/index.ts";
import type { SourceChoice } from "./draft.ts";
import type { SqlAccess, SqlChange } from "./sql.ts";

/**
 * What a group may do, as the middle of a sentence: "Analysts **can build
 * questions** on Sales". The permissions screens say every grant this way,
 * where it is set and in the list of changes before saving.
 */

/** A data level as a verb phrase. */
export function dataLevelWords(level: DataLevel): string {
  switch (level) {
    case "query":
      return t("can build questions");
    case "view":
      return t("can see saved questions");
    default:
      return t("cannot see anything");
  }
}

/** A whole-source choice as a verb phrase; `native` adds SQL. */
export function sourceChoiceWords(choice: SourceChoice): string {
  return choice === "native" ? t("can build questions and write SQL") : dataLevelWords(choice);
}

/**
 * What SQL someone's access to a whole data source comes to, for a person
 * and for a group alike: the whole source is what questions written in SQL
 * need, whatever each table gives.
 */
export function sqlWords(access: SourceAccess, place: string): string {
  if (access.level === "query" && access.native) return t("Can write SQL on {place}.", { place });
  return access.level === "none"
    ? t("Cannot see questions written in SQL on {place}.", { place })
    : t("Can see questions written in SQL on {place}.", { place });
}

/** Access to SQL as a verb phrase. */
export function sqlAccessWords(access: SqlAccess): string {
  if (access === "write") return t("can write SQL");
  if (access === "none") return t("cannot see questions written in SQL");
  return t("can see questions written in SQL");
}

/** What a change of access to SQL comes to, as a verb phrase: of what someone sees as before, only writing. */
export function sqlChangeWords({ was, is, isKept }: SqlChange): string {
  if (is !== "see") return sqlAccessWords(is);
  if (was !== "none") return t("cannot write SQL");
  return isKept ? t("can only see questions written in SQL") : sqlAccessWords(is);
}

/** Why adding different access to a place changed nothing, and went to what someone else gave there. */
export function heldWords(group: string, place: string): string {
  return t("Someone else has already given {group} different access to {place}. Nothing changed.", {
    group,
    place,
  });
}

/** The choices for a whole source, most permissive last. */
export function sourceChoices(): { value: SourceChoice; label: string }[] {
  return (["none", "view", "query", "native"] as const).map((value) => ({
    value,
    label: sourceChoiceWords(value),
  }));
}

/** The choices for a schema or a table. */
export function scopeChoices(): { value: DataLevel; label: string }[] {
  return (["none", "view", "query"] as const).map((value) => ({
    value,
    label: dataLevelWords(value),
  }));
}

/** A content level as a verb phrase. */
export function contentLevelWords(level: ContentLevel): string {
  switch (level) {
    case "edit":
      return t("can edit");
    case "view":
      return t("can see");
    default:
      return t("cannot see");
  }
}

/** The choices for a collection. */
export function contentChoices(): { value: ContentLevel; label: string }[] {
  return (["none", "view", "edit"] as const).map((value) => ({
    value,
    label: contentLevelWords(value),
  }));
}

/** A grant's words for its level, whatever its scope. */
export function grantWords(grant: DataGrant | undefined): string {
  if (!grant) return dataLevelWords("none");
  if (grant.scope.kind === "source") {
    return sourceChoiceWords(grant.level === "query" && grant.native ? "native" : grant.level);
  }
  return dataLevelWords(grant.level);
}
