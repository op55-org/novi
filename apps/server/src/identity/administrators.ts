import { ADMIN_GROUP_ID, NoviError } from "@novi/core";
import { type SQL, sql } from "drizzle-orm";
import { inIds, notInIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { MANUAL_ORIGIN } from "../db/schema.ts";
import { readSignInRequired } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { wayInIds } from "./ways-in.ts";

/** Serializes changes that could leave no administrator; an arbitrary constant. */
export const ADMIN_LOCK = 7_366_840_113;

/**
 * Whether Novi keeps an administrator who can sign in: the one rule every
 * change that can take away an administrator, a way in, or a membership of
 * Administrators asks, under the administrators' lock (`ADMIN_LOCK`), so
 * two changes at once cannot each count on the administrator the other
 * takes away. Deactivating someone, taking them out of Administrators,
 * requiring single sign-on, and what ends a provider's ways in or the
 * memberships it gave (deleting it, turning it off, mapping nothing to
 * Administrators any more, disconnecting someone, a sign-in whose claims
 * no longer give Administrators) each describe what they take away as a
 * `Change`, counted before it is written.
 *
 * An administrator who can sign in is active, in Administrators, and has a
 * way in: a password while single sign-on is not required, or an identity
 * at a provider people can sign in through (`waysIn`). One whose only way
 * in is what the change ends does not count.
 */

/** What says who can sign in on this server. */
type Here = Pick<Services, "signIn" | "config">;

/** What a change ends, for one provider: for everyone there, or only for `userId`. */
export interface Ending {
  providerId: string;
  /** Only this person's identity and memberships there; everyone's when absent. */
  userId?: string;
  /** Its identities stop being a way in. */
  signIn: boolean;
  /** The memberships of Administrators it gave end. */
  memberships: boolean;
}

/** What a change takes away, as the rule counts it. Each part is optional. */
export interface Change {
  /** What it ends at one provider. */
  provider?: Ending;
  /** The people it deactivates. */
  deactivates?: readonly string[];
  /** The people whose membership of Administrators that an administrator gave it removes. */
  removesChosenAdministrators?: readonly string[];
  /** Whether it requires single sign-on, so that no password is a way in. */
  requiresSingleSignOn?: boolean;
}

/** `true` when a row is among what `ending` ends; `false` when nothing ends. */
function ends(ending: Ending | undefined, part: "signIn" | "memberships", alias: "m" | "i"): SQL {
  if (ending === undefined || !ending[part]) return sql`false`;
  const column = alias === "m" ? sql.raw(`"m"."provider_id"`) : sql.raw(`"i"."provider_id"`);
  const user = alias === "m" ? sql.raw(`"m"."user_id"`) : sql.raw(`"i"."user_id"`);
  return ending.userId === undefined
    ? sql`${column} = ${ending.providerId}`
    : sql`(${column} = ${ending.providerId} and ${user} = ${ending.userId})`;
}

/**
 * The active administrators who can sign in once `change` is done (now,
 * when null), by id, in no order.
 */
export async function administratorsWhoCanSignIn(
  services: Here,
  executor: Executor,
  change: Change | null,
): Promise<string[]> {
  const { provider, deactivates = [], removesChosenAdministrators = [] } = change ?? {};
  const required = change?.requiresSingleSignOn === true || (await readSignInRequired(executor));
  // A password is a way in only while single sign-on is not required.
  const password = required ? sql`false` : sql`"u"."password_hash" is not null`;
  const providers = await wayInIds(services, executor);
  const result = await executor.execute(sql`
    select "u"."id" from "users" "u"
    where "u"."active"
      and ${notInIds(sql.raw(`"u"."id"`), deactivates)}
      and exists (
        select 1 from "memberships" "m"
        where "m"."user_id" = "u"."id" and "m"."group_id" = ${ADMIN_GROUP_ID}
          and not coalesce(${ends(provider, "memberships", "m")}, false)
          and not ("m"."origin" = ${MANUAL_ORIGIN}
            and ${inIds(sql.raw(`"m"."user_id"`), removesChosenAdministrators)}))
      and (
        ${password}
        or exists (
          select 1 from "identities" "i"
          where "i"."user_id" = "u"."id"
            and ${inIds(sql.raw(`"i"."provider_id"`), providers)}
            and not coalesce(${ends(provider, "signIn", "i")}, false)))`);
  return rowsOf(result).map((row) => String(row.id));
}

/**
 * Whether `change` would leave no active administrator who can sign in
 * where one can now. Takes the administrators' lock first, so two changes
 * at once cannot each count on the other's administrator; the caller holds
 * the rows it will change before calling, as every such change does. Where
 * none can sign in already, nothing more is lost, and the recovery command
 * is the way back.
 */
export async function wouldStrandAdministrators(
  services: Here,
  executor: Executor,
  change: Change,
): Promise<boolean> {
  await executor.execute(sql`select pg_advisory_xact_lock(${ADMIN_LOCK})`);
  if ((await administratorsWhoCanSignIn(services, executor, change)).length > 0) return false;
  return (await administratorsWhoCanSignIn(services, executor, null)).length > 0;
}

/**
 * Refuses `change` when it would leave no active administrator who can
 * sign in. `doing` names the change for the message ("Deleting Acme"),
 * and `first` what to do before it.
 */
export async function assertAdministratorRemains(
  services: Here,
  executor: Executor,
  change: Change,
  doing: string,
  first = "make someone who signs in another way (with a password, or through another provider) an administrator",
): Promise<void> {
  if (await wouldStrandAdministrators(services, executor, change)) {
    throw new NoviError(
      "conflict",
      `${doing} would leave Novi with no administrator who can sign in. First ${first}.`,
    );
  }
}

/** What to do first before taking a person away from Administrators. */
export const ANOTHER_ADMINISTRATOR = "make someone else who can sign in an administrator";
