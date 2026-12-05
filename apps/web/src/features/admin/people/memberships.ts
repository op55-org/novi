import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type GroupMember,
  groupRoutes,
  type MembershipOrigin,
  type UserDetail,
} from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { apiQuery, call } from "../../../api/index.ts";
import { locale, t } from "../../../i18n/index.ts";
import { invalidatePeople } from "./data.ts";

/**
 * Everything that reads or changes who is in which group. A person can be
 * in a group two ways at once: an administrator added them, and a sign-in
 * provider says they belong (replaced at each sign-in through it). The
 * screens show one membership per person and group, removable here only
 * when an administrator made it; a provider's says where it comes from.
 */

/** One person's place in one group, however many ways they are in it. */
export interface Membership {
  group: { id: string; name: string };
  /** An administrator added them; only this can be undone here. */
  byPerson: boolean;
  /** A sign-in provider says they belong. */
  byProvider: boolean;
  /** The names of the sign-in providers that say so. */
  providers: string[];
}

/** What a membership's origins say: whether an administrator added it, and which providers give it. */
function fromOrigins(origins: readonly MembershipOrigin[]) {
  const providers = [
    ...new Set(
      origins.flatMap((origin) => (origin.kind === "provider" ? [origin.providerName] : [])),
    ),
  ];
  return {
    byPerson: origins.some((origin) => origin.kind === "manual"),
    byProvider: providers.length > 0,
    providers,
  };
}

/** A person's groups other than Everyone, one membership per group, in the order the server lists them. */
export function membershipsOf(user: Pick<UserDetail, "groups">): Membership[] {
  const byGroup = new Map<string, { name: string; origins: MembershipOrigin[] }>();
  for (const entry of user.groups) {
    if (entry.id === EVERYONE_GROUP_ID) continue;
    const origins = [...(byGroup.get(entry.id)?.origins ?? []), ...entry.origins];
    byGroup.set(entry.id, { name: entry.name, origins });
  }
  return [...byGroup].map(([id, { name, origins }]) => ({
    group: { id, name },
    ...fromOrigins(origins),
  }));
}

/** Whether a person is in Administrators, however they came to be. */
export function isAdministrator(user: Pick<UserDetail, "groups">): boolean {
  return user.groups.some((group) => group.id === ADMIN_GROUP_ID);
}

/** One member of a group as its page lists them. */
export interface Member {
  user: GroupMember["user"];
  byPerson: boolean;
  byProvider: boolean;
  providers: string[];
  /** Who added them, when an administrator did. */
  addedBy: GroupMember["addedBy"];
  addedAt: string;
  /**
   * Whether removing them is offered: an administrator added them, and the
   * server allows it (not the last administrator). Removing them leaves what
   * a provider gives.
   */
  canRemove: boolean;
}

/** A group's members, one entry per person, by name. */
export function membersOf(members: readonly GroupMember[]): Member[] {
  const byUser = new Map<string, Member>();
  for (const entry of members) {
    const read = fromOrigins(entry.origins);
    const current = byUser.get(entry.user.id);
    byUser.set(entry.user.id, {
      user: entry.user,
      byPerson: read.byPerson || (current?.byPerson ?? false),
      byProvider: read.byProvider || (current?.byProvider ?? false),
      providers: [...new Set([...(current?.providers ?? []), ...read.providers])],
      addedBy: entry.addedBy ?? current?.addedBy ?? null,
      addedAt: entry.addedAt,
      canRemove: (read.byPerson && entry.canRemove) || (current?.canRemove ?? false),
    });
  }
  return [...byUser.values()].sort((a, b) => a.user.name.localeCompare(b.user.name));
}

/**
 * Where a membership comes from, when a sign-in provider gives it: "From
 * Okta", or "Added, and from Okta" when an administrator added them too.
 * Null when only an administrator did.
 */
export function membershipSource(membership: {
  byPerson: boolean;
  byProvider: boolean;
  providers: readonly string[];
}): string | null {
  if (!membership.byProvider) return null;
  const providers = joinNames(membership.providers);
  return membership.byPerson
    ? t("Added, and from {providers}", { providers })
    : t("From {providers}", { providers });
}

/** Names joined for a sentence: "Okta", "Okta and Google". */
function joinNames(names: readonly string[]): string {
  try {
    return new Intl.ListFormat(locale(), { style: "long", type: "conjunction" }).format(names);
  } catch {
    return names.join(", ");
  }
}

/** A group's members, as the server lists them. */
export const groupMembersQuery = (id: string) => apiQuery(groupRoutes.members, { params: { id } });

/** Adds a person to a group. Adding someone already in it changes nothing. */
export function addMembership(groupId: string, userId: string, signal?: AbortSignal) {
  return call(groupRoutes.addMember, { params: { id: groupId, userId } }, { signal });
}

/**
 * Removes what an administrator made of a person's membership; a provider's
 * stays. Where a provider is the only origin, the server refuses.
 */
export function removeMembership(groupId: string, userId: string, signal?: AbortSignal) {
  return call(groupRoutes.removeMember, { params: { id: groupId, userId } }, { signal });
}

/**
 * Adds and removes members of a group, one request at a time, then marks
 * people and groups stale. Once `signal` aborts (the screen went away),
 * nothing more is sent.
 */
export async function changeMembers(
  queryClient: QueryClient,
  change: { groupId: string; add?: readonly string[]; remove?: readonly string[] },
  signal: AbortSignal,
): Promise<void> {
  try {
    for (const userId of change.add ?? []) {
      signal.throwIfAborted();
      await addMembership(change.groupId, userId, signal);
    }
    for (const userId of change.remove ?? []) {
      signal.throwIfAborted();
      await removeMembership(change.groupId, userId, signal);
    }
  } finally {
    await invalidatePeople(queryClient);
  }
}
