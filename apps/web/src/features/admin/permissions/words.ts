import type { ContentLevel, DataGrant, DataLevel, SourceAccess } from "@novi/core";
import { locale, t } from "../../../i18n/index.ts";
import type { SourceChoice } from "./draft.ts";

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

/** Names joined for a sentence: "Sales", "Sales and Finance", "Sales, Finance, and Ops". */
export function joinNames(names: readonly string[]): string {
  try {
    return new Intl.ListFormat(locale(), { style: "long", type: "conjunction" }).format(names);
  } catch {
    return names.join(", ");
  }
}
