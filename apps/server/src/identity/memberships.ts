import type { MembershipOrigin } from "@novi/core";
import { eq } from "drizzle-orm";
import { MANUAL_ORIGIN, memberships, signInProviders } from "../db/schema.ts";

/**
 * Memberships by origin: a row per reason a person is in a group (an
 * administrator added them, or a sign-in provider's claims). They are in it
 * while any row is there.
 */

/** What each membership row says, with its provider's name: select these and give them to `originOf`. */
export const originColumns = {
  origin: memberships.origin,
  providerName: signInProviders.name,
};

/** Joins a membership query to the provider that gave each row. */
export const providerOfMembership = eq(signInProviders.id, memberships.providerId);

/** One membership row's origin, as the people and group screens show it. */
export function originOf(row: { origin: string; providerName: string | null }): MembershipOrigin {
  if (row.origin === MANUAL_ORIGIN) return { kind: "manual" };
  return {
    kind: "provider",
    providerId: row.origin,
    providerName: row.providerName ?? "A sign-in provider",
  };
}

/** Origins in a stable order: an administrator's first, then providers by name. */
export function sortOrigins(origins: MembershipOrigin[]): MembershipOrigin[] {
  const rank = (origin: MembershipOrigin) => (origin.kind === "manual" ? "" : origin.providerName);
  return [...origins].sort((a, b) => rank(a).localeCompare(rank(b)));
}
