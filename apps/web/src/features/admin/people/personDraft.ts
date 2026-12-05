import { ADMIN_GROUP_ID, type UserAttributes, type UserDetail } from "@novi/core";
import { type AttributeRow, attributeRows, attributesOf, sameAttributes } from "./attributes.ts";
import { membershipsOf } from "./memberships.ts";

/**
 * A person's details as their form holds them while they are changed, and
 * the read of the person the changes were started from. The server keeps
 * no revision of a person, so the form compares that read with a new one
 * before saving, and moves its changes onto newer reads.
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
    attributes: attributeRows(person.attributes),
  };
}

/** What saving a draft changes, as the requests it takes. */
export interface PersonChanges {
  update: { name?: string; email?: string; attributes?: UserAttributes };
  /** Groups to add them to; Administrators among them when the switch was turned on. */
  add: string[];
  remove: string[];
}

/** What a draft started from `base` changes. */
export function changesOf(base: UserDetail, draft: PersonDraft): PersonChanges {
  const from = draftOf(base);
  const update: PersonChanges["update"] = {};
  if (draft.name.trim() !== base.name) update.name = draft.name.trim();
  if (draft.email.trim().toLowerCase() !== base.email) update.email = draft.email.trim();
  const attributes = attributesOf(draft.attributes);
  if (!sameAttributes(attributes, base.attributes)) update.attributes = attributes;
  const add = draft.groups.filter((id) => !from.groups.includes(id));
  const remove = from.groups.filter((id) => !draft.groups.includes(id));
  if (draft.admin && !from.admin) add.push(ADMIN_GROUP_ID);
  if (!draft.admin && from.admin) remove.push(ADMIN_GROUP_ID);
  return { update, add, remove };
}

/** Whether saving would send anything. */
export function hasChanges(changes: PersonChanges): boolean {
  return (
    Object.keys(changes.update).length > 0 || changes.add.length > 0 || changes.remove.length > 0
  );
}

/** Whether what the form shows of a person differs between two reads of them. */
export function changedBetween(before: UserDetail, after: UserDetail): boolean {
  const a = draftOf(before);
  const b = draftOf(after);
  return (
    a.name !== b.name ||
    a.email !== b.email ||
    a.admin !== b.admin ||
    a.groups.length !== b.groups.length ||
    a.groups.some((id) => !b.groups.includes(id)) ||
    !sameAttributes(before.attributes, after.attributes)
  );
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
 * it changed stays changed, and everything else is as `next` has it.
 */
export function rebaseDraft(base: UserDetail, draft: PersonDraft, next: UserDetail): PersonDraft {
  const from = draftOf(base);
  const to = draftOf(next);
  const changes = changesOf(base, draft);
  const added = changes.add.filter((id) => id !== ADMIN_GROUP_ID && !to.groups.includes(id));
  return {
    name: changes.update.name === undefined ? to.name : draft.name,
    email: changes.update.email === undefined ? to.email : draft.email,
    admin: draft.admin === from.admin ? to.admin : draft.admin,
    groups: [...to.groups.filter((id) => !changes.remove.includes(id)), ...added],
    attributes: rebaseAttributes(base.attributes, draft.attributes, next.attributes),
  };
}
