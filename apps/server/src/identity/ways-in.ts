import { asc, eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { signInProviders } from "../db/schema.ts";
import type { Services } from "../services.ts";
import type { ProviderRow } from "./sign-in-providers.ts";

/**
 * Which providers are a way in now, asked here by everything that signs
 * someone in and by every count of who can: the administrators there would
 * be left, the people single sign-on would lock out, the last provider
 * while it is required, and the ways a person is offered to sign in again.
 * A provider turned on is not enough: one this server cannot use (its kind
 * is not here, the operator does not provide what it depends on, or its
 * settings do not go with Novi's own address, `cannotUse`) signs no one
 * in, so nobody may be counted on to come in by it.
 */

/** What says whether this server can use a provider. */
type Here = Pick<Services, "signIn" | "config">;

/** Whether people can sign in through `provider` now. */
export function isWayIn(
  services: Here,
  provider: Pick<ProviderRow, "enabled" | "type" | "settings">,
): boolean {
  if (!provider.enabled) return false;
  const kind = services.signIn.kind(provider.type);
  return kind !== undefined && !kind.cannotUse?.(services, provider.settings);
}

/** The providers people can sign in through now, by name. */
export async function waysIn(services: Here, executor: Executor): Promise<ProviderRow[]> {
  const enabled = await executor
    .select()
    .from(signInProviders)
    .where(eq(signInProviders.enabled, true))
    .orderBy(asc(signInProviders.name));
  return enabled.filter((provider) => isWayIn(services, provider));
}

/** The ids of the providers people can sign in through now, for a statement. */
export async function wayInIds(services: Here, executor: Executor): Promise<string[]> {
  return (await waysIn(services, executor)).map((provider) => provider.id);
}
