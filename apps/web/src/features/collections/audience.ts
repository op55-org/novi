import type { CollectionAudience, Me } from "@novi/core";
import { locale, t } from "../../i18n/index.ts";

/**
 * Who can open what is in a collection, in words. The server decides it
 * (`audience` on every collection it returns); these only say it.
 */

/** Something whose audience is said: a collection, its owner, and who can open it. */
export interface Audienced {
  personalOwnerId: string | null;
  audience: CollectionAudience;
}

/** The groups that can, by name, with how many more: "Sales, Finance, Ops, and 2 more". */
function groupNames(audience: Extract<CollectionAudience, { kind: "groups" }>): string {
  const names = audience.groups.map((group) => group.name);
  if (audience.more > 0) names.push(t("{count} more", { count: audience.more }));
  return new Intl.ListFormat(locale(), { style: "long", type: "conjunction" }).format(names);
}

/**
 * In a word or two, beside a collection's name in a picker or the tree:
 * "Only you", "Everyone", "Sales and Finance", "Administrators".
 */
export function audienceWords(collection: Audienced, me: Me): string {
  const audience = collection.audience;
  switch (audience.kind) {
    case "personal":
      return collection.personalOwnerId === me.user.id ? t("Only you") : t("Only its owner");
    case "everyone":
      return t("Everyone");
    case "groups":
      return audience.groups.length === 0 ? t("Administrators") : groupNames(audience);
  }
}

/**
 * Who can open it as the start of a sentence: "Only you", "Everyone",
 * "People in Sales and Finance", "Only administrators".
 */
export function audienceSubject(collection: Audienced, me: Me): string {
  const audience = collection.audience;
  if (audience.kind === "groups") {
    return audience.groups.length === 0
      ? t("Only administrators")
      : t("People in {groups}", { groups: groupNames(audience) });
  }
  return audienceWords(collection, me);
}

/** Whether people other than its owner (and administrators) can open what is in it. */
export function isShared(audience: CollectionAudience): boolean {
  return audience.kind === "everyone" || (audience.kind === "groups" && audience.groups.length > 0);
}

/** Whether two audiences say the same, so a collection inside another need not say it again. */
export function sameAudience(a: CollectionAudience, b: CollectionAudience): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== "groups" || b.kind !== "groups") return true;
  return (
    a.more === b.more &&
    a.groups.length === b.groups.length &&
    a.groups.every((group, index) => group.id === b.groups[index]?.id)
  );
}

/**
 * Whether everyone who can open what is in a collection with audience
 * `readers` can open what is in one with audience `place` too: a reader's
 * dashboard showing a question from `place`. Everyone reaches any reader;
 * a personal collection or administrators alone reach only themselves;
 * groups reach the groups they list, when both lists are whole.
 */
export function reaches(place: CollectionAudience, readers: CollectionAudience): boolean {
  if (place.kind === "everyone") return true;
  // Its owner, or administrators alone, can open what they put on it.
  if (readers.kind === "personal") return true;
  if (readers.kind === "groups" && readers.groups.length === 0) return true;
  if (readers.kind === "everyone" || place.kind === "personal") return false;
  if (place.more > 0 || readers.more > 0) return sameAudience(place, readers);
  const ids = new Set(place.groups.map((group) => group.id));
  return readers.groups.every((group) => ids.has(group.id));
}
