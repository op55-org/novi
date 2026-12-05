import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type GroupMember,
  groupRoutes,
  type UserDetail,
} from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiQuery, call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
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
}

/** A person's groups other than Everyone, one membership per group, in the order the server lists them. */
export function membershipsOf(user: Pick<UserDetail, "groups">): Membership[] {
  const byGroup = new Map<string, Membership>();
  for (const entry of user.groups) {
    if (entry.id === EVERYONE_GROUP_ID) continue;
    const membership = byGroup.get(entry.id) ?? {
      group: { id: entry.id, name: entry.name },
      byPerson: false,
      byProvider: false,
    };
    if (entry.source === "person") membership.byPerson = true;
    else membership.byProvider = true;
    byGroup.set(entry.id, membership);
  }
  return [...byGroup.values()];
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
  /** Who added them, when an administrator did. */
  addedBy: GroupMember["addedBy"];
  addedAt: string;
  /** Whether removing them here is offered: an administrator added them, and the server allows it. */
  canRemove: boolean;
}

/** A group's members, one entry per person, by name. */
export function membersOf(members: readonly GroupMember[]): Member[] {
  const byUser = new Map<string, Member>();
  for (const entry of members) {
    const current = byUser.get(entry.user.id);
    const byPerson = entry.source === "person";
    if (!current) {
      byUser.set(entry.user.id, {
        user: entry.user,
        byPerson,
        byProvider: !byPerson,
        addedBy: byPerson ? entry.addedBy : null,
        addedAt: entry.addedAt,
        canRemove: byPerson && entry.canRemove,
      });
      continue;
    }
    if (byPerson) {
      current.byPerson = true;
      current.addedBy = entry.addedBy;
      current.addedAt = entry.addedAt;
      current.canRemove = entry.canRemove;
    } else {
      current.byProvider = true;
    }
  }
  return [...byUser.values()].sort((a, b) => a.user.name.localeCompare(b.user.name));
}

/** Where a membership comes from, when it is not only an administrator's doing. */
export function membershipSource(membership: { byPerson: boolean; byProvider: boolean }) {
  if (!membership.byProvider) return null;
  return membership.byPerson ? t("Added, and from sign-in") : t("From sign-in");
}

/** A group's members, as the server lists them. */
export const groupMembersQuery = (id: string) => apiQuery(groupRoutes.members, { params: { id } });

/** Adds a person to a group. Adding someone already in it changes nothing. */
export function addMembership(groupId: string, userId: string) {
  return call(groupRoutes.addMember, { params: { id: groupId, userId } });
}

/** Removes what an administrator made of a person's membership; a provider's stays. */
export function removeMembership(groupId: string, userId: string) {
  return call(groupRoutes.removeMember, { params: { id: groupId, userId } });
}

/** Adds and removes memberships, then marks people and groups stale. */
export function useMembershipChange() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (change: {
      groupId: string;
      add?: readonly string[];
      remove?: readonly string[];
    }) => {
      for (const userId of change.add ?? []) await addMembership(change.groupId, userId);
      for (const userId of change.remove ?? []) await removeMembership(change.groupId, userId);
    },
    onSettled: () => invalidatePeople(queryClient),
  });
}
