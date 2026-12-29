import { ADMIN_GROUP_ID, type UserAttributes, type UserDetail } from "@novi/core";
import { type AttributeRow, attributeRows, attributesOf, sameAttributes } from "./attributes.ts";
import { membershipsOf } from "./memberships.ts";

/**
 * A person's details as their form holds them while they are changed, and
 * what saving them sends: only what changed, with the revision of the read
 * the changes were started from, so a save over someone else's change meets
 * the server's conflict. Changes can be moved onto a newer read.
 */

/** What a person's form holds. */
export interface PersonDraft {
  name: string;
  email: string;
  /** Whether an administrator made them one (a provider's say is not changed here). */
  admin: boolean;
  /** The groups an administrator put them in, other than the built-in ones. */
  groups: string[];
  attributes: AttributeRow[];
}

/**
 * The attributes an administrator sets: all but those a provider gives,
 * which change only when the person signs in through it.
 */
function ownAttributes(person: UserDetail): UserAttributes {
  return Object.fromEntries(
    Object.entries(person.attributes).filter(([name]) => !(name in person.providedAttributes)),
  );
}

/** The attributes a provider gives the person, as they are. */
function givenAttributes(person: UserDetail): UserAttributes {
  return Object.fromEntries(
    Object.entries(person.attributes).filter(([name]) => name in person.providedAttributes),
  );
}

/** A person as their form starts. */
export function draftOf(person: UserDetail): PersonDraft {
  const memberships = membershipsOf(person);
  return {
    name: person.name,
    email: person.email,
    admin: memberships.some(
      (membership) => membership.group.id === ADMIN_GROUP_ID && membership.byPerson,
    ),
    groups: memberships
      .filter((membership) => membership.byPerson && membership.group.id !== ADMIN_GROUP_ID)
      .map((membership) => membership.group.id),
    attributes: attributeRows(ownAttributes(person)),
  };
}

/**
 * What saving a draft sends, besides the revision: only what it changed.
 * `groupIds` is every group an administrator chose, Administrators among
 * them when the switch is on; it is sent whole when any of them changed.
 */
export interface PersonChanges {
  name?: string;
  email?: string;
  attributes?: UserAttributes;
  groupIds?: string[];
}

/** The groups a draft has an administrator choose, Administrators among them. */
function chosenGroups(draft: Pick<PersonDraft, "admin" | "groups">): string[] {
  return draft.admin ? [...draft.groups, ADMIN_GROUP_ID] : [...draft.groups];
}

/** What a draft started from `base` changes. */
export function changesOf(base: UserDetail, draft: PersonDraft): PersonChanges {
  const from = draftOf(base);
  const changes: PersonChanges = {};
  if (draft.name.trim() !== base.name) changes.name = draft.name.trim();
  if (draft.email.trim().toLowerCase() !== base.email) changes.email = draft.email.trim();
  // What a provider gives is sent back as it was read: the server refuses any change to it.
  const attributes = { ...attributesOf(draft.attributes), ...givenAttributes(base) };
  if (!sameAttributes(attributes, base.attributes)) changes.attributes = attributes;
  const before = chosenGroups(from);
  const after = chosenGroups(draft);
  if (after.length !== before.length || after.some((id) => !before.includes(id))) {
    changes.groupIds = after;
  }
  return changes;
}

/** Whether saving would send anything. */
export function hasChanges(changes: PersonChanges): boolean {
  return Object.keys(changes).length > 0;
}

/** Rows moved onto newer attributes: the ones changed here stay as typed, the rest as `next` has them. */
function rebaseAttributes(
  base: UserAttributes,
  rows: AttributeRow[],
  next: UserAttributes,
): AttributeRow[] {
  if (sameAttributes(base, next)) return rows;
  const mine = attributesOf(rows);
  const touched = new Set(
    [...Object.keys(mine), ...Object.keys(base)].filter(
      (name) => JSON.stringify(mine[name]) !== JSON.stringify(base[name]),
    ),
  );
  const kept = attributeRows(
    Object.fromEntries(Object.entries(next).filter(([name]) => !touched.has(name))),
  );
  const changed = rows.filter((row) => row.name.trim() === "" || touched.has(row.name.trim()));
  return [...kept, ...changed];
}

/**
 * A draft started from `base` moved onto a newer read of the person: what
 * it changed stays changed, and everything else is as `next` has it. A name
 * or an address that says the same as `base`, a blank after it say, stays as
 * typed while `next` says that too: the next word may follow.
 */
export function rebaseDraft(base: UserDetail, draft: PersonDraft, next: UserDetail): PersonDraft {
  const from = draftOf(base);
  const to = draftOf(next);
  const changes = changesOf(base, draft);
  const added = draft.groups.filter((id) => !from.groups.includes(id) && !to.groups.includes(id));
  const removed = from.groups.filter((id) => !draft.groups.includes(id));
  return {
    name: changes.name === undefined && to.name !== from.name ? to.name : draft.name,
    email: changes.email === undefined && to.email !== from.email ? to.email : draft.email,
    admin: draft.admin === from.admin ? to.admin : draft.admin,
    groups: [...to.groups.filter((id) => !removed.includes(id)), ...added],
    attributes: rebaseAttributes(ownAttributes(base), draft.attributes, ownAttributes(next)),
  };
}
