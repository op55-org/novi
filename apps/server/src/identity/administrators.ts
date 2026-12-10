import { ADMIN_GROUP_ID, NoviError } from "@novi/core";
import { type SQL, sql } from "drizzle-orm";
import { type Executor, rowsOf } from "../db/database.ts";
import { readSignInRequired } from "../services/settings.ts";
import { ADMIN_LOCK } from "./people.ts";

/**
 * Whether Novi keeps an administrator who can sign in. A change that ends
 * a provider's ways in or the memberships it gave (deleting it, turning it
 * off, mapping nothing to Administrators any more, disconnecting someone)
 * is refused when it would leave none, under the lock every change that
 * can remove an administrator takes.
 *
 * An administrator who can sign in is active, in Administrators, and has a
 * way in: a password while single sign-on is not required, or an identity
 * at an enabled provider. One whose only way in is what the change ends
 * does not count.
 */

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

/** `true` when a row is among what `ending` ends; `false` when nothing ends. */
function ends(ending: Ending | null, part: "signIn" | "memberships", alias: "m" | "i"): SQL {
  if (ending === null || !ending[part]) return sql`false`;
  const column = alias === "m" ? sql.raw(`"m"."provider_id"`) : sql.raw(`"i"."provider_id"`);
  const user = alias === "m" ? sql.raw(`"m"."user_id"`) : sql.raw(`"i"."user_id"`);
  return ending.userId === undefined
    ? sql`${column} = ${ending.providerId}`
    : sql`(${column} = ${ending.providerId} and ${user} = ${ending.userId})`;
}

/** How many active administrators can sign in once `ending` is done (now, when null). */
export async function administratorsWhoCanSignIn(
  executor: Executor,
  ending: Ending | null,
): Promise<number> {
  // A password is a way in only while single sign-on is not required.
  const password = (await readSignInRequired(executor))
    ? sql`false`
    : sql`"u"."password_hash" is not null`;
  const result = await executor.execute(sql`
    select count(*)::int as n from "users" "u"
    where "u"."active"
      and exists (
        select 1 from "memberships" "m"
        where "m"."user_id" = "u"."id" and "m"."group_id" = ${ADMIN_GROUP_ID}
          and not coalesce(${ends(ending, "memberships", "m")}, false))
      and (
        ${password}
        or exists (
          select 1 from "identities" "i"
          join "sign_in_providers" "p" on "p"."id" = "i"."provider_id"
          where "i"."user_id" = "u"."id" and "p"."enabled"
            and not coalesce(${ends(ending, "signIn", "i")}, false)))`);
  const [row] = rowsOf(result);
  return Number(row?.n ?? 0);
}

/**
 * Whether `ending` would leave no active administrator who can sign in
 * where one can now. Takes the administrators' lock first, so two changes
 * at once cannot each count on the other's administrator; the caller holds
 * the rows it will change before calling, as every such change does.
 */
export async function wouldStrandAdministrators(
  executor: Executor,
  ending: Ending,
): Promise<boolean> {
  await executor.execute(sql`select pg_advisory_xact_lock(${ADMIN_LOCK})`);
  if ((await administratorsWhoCanSignIn(executor, ending)) > 0) return false;
  return (await administratorsWhoCanSignIn(executor, null)) > 0;
}

/**
 * Refuses `ending` when it would leave no active administrator who can
 * sign in. `doing` names the change for the message: "Deleting Acme".
 */
export async function assertAdministratorRemains(
  executor: Executor,
  ending: Ending,
  doing: string,
): Promise<void> {
  if (await wouldStrandAdministrators(executor, ending)) {
    throw new NoviError(
      "conflict",
      `${doing} would leave Novi with no administrator who can sign in. First make someone who signs in another way (with a password, or through another provider) an administrator.`,
    );
  }
}
