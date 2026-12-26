import { NoviError, type UserDetail } from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  identities,
  memberships,
  providedAttributes,
  signInProviders,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { revokePersonTokens } from "./access-tokens.ts";
import { assertAdministratorRemains } from "./administrators.ts";
import { getUser } from "./people.ts";
import { endProviderSessions } from "./sessions.ts";

/**
 * Disconnecting a person from a sign-in provider: undoing a wrong join, or
 * taking away a way in without deleting the provider for everyone.
 */

/**
 * Removes a person's identity at a provider with what it gave them: the
 * memberships (each audited as one removed by hand is), the attributes,
 * and the sessions begun through it. Their tokens are revoked, for good:
 * Disconnect says the identity was not this person, and whoever it was may
 * have made them; Novi cannot tell which were. Their next sign-in there is
 * decided as a first one. Refused when no administrator who can sign in
 * would be left.
 */
export async function disconnectIdentity(
  services: Services,
  actor: Actor,
  userId: string,
  providerId: string,
): Promise<UserDetail> {
  return transaction(services.db, async (tx) => {
    // Locked in the order a sign-in locks them: the provider, the person, their memberships.
    const [provider] = await tx
      .select({ name: signInProviders.name })
      .from(signInProviders)
      .where(eq(signInProviders.id, providerId))
      .for("share");
    const [user] = await tx
      .select({ name: users.name, attributes: users.attributes })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!user) throw new NoviError("not-found", "There is no such person.");
    const connected = provider
      ? await tx
          .select({ id: identities.id })
          .from(identities)
          .where(and(eq(identities.userId, userId), eq(identities.providerId, providerId)))
      : [];
    if (!provider || connected.length === 0) {
      throw new NoviError(
        "not-found",
        `${user.name} does not sign in through that provider. Reload the page to see how they do.`,
      );
    }
    const given = await tx
      .select({ groupId: memberships.groupId })
      .from(memberships)
      .where(and(eq(memberships.userId, userId), eq(memberships.providerId, providerId)))
      .orderBy(asc(memberships.groupId))
      .for("update");
    await assertAdministratorRemains(
      services,
      tx,
      { provider: { providerId, userId, signIn: true, memberships: true } },
      `Disconnecting ${user.name} from ${provider.name}`,
    );
    await tx
      .delete(identities)
      .where(and(eq(identities.userId, userId), eq(identities.providerId, providerId)));
    await tx
      .delete(memberships)
      .where(and(eq(memberships.userId, userId), eq(memberships.providerId, providerId)));
    const attributes = await tx
      .delete(providedAttributes)
      .where(
        and(eq(providedAttributes.userId, userId), eq(providedAttributes.providerId, providerId)),
      )
      .returning({ name: providedAttributes.name });
    const kept = { ...user.attributes };
    for (const { name } of attributes) delete kept[name];
    await tx
      .update(users)
      .set({
        attributes: kept,
        revision: sql`${users.revision} + 1`,
        updatedAt: services.clock.now(),
      })
      .where(eq(users.id, userId));
    const signedOut = (await endProviderSessions(tx, providerId, userId)).length;
    const tokensRevoked = await revokePersonTokens(
      tx,
      userId,
      actor.subject.type === "user" ? actor.subject.userId : null,
      services.clock.now(),
    );
    for (const { groupId } of given) {
      await audit(services, tx, actor, {
        action: "group.remove-member",
        entityType: "group",
        entityId: groupId,
        details: { userId, providerId },
      });
    }
    await audit(services, tx, actor, {
      action: "identity.disconnect",
      entityType: "user",
      entityId: userId,
      details: {
        providerId,
        groups: given.length,
        attributes: attributes.map((row) => row.name),
        signedOut: signedOut > 0,
        tokensRevoked,
      },
    });
    return getUser(services, tx, userId);
  });
}
