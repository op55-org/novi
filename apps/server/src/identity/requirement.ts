import { NoviError, type SignInSettings } from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { byBytes, sessions, signInProviders, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import {
  readCounter,
  readSignInRequired,
  SIGN_IN_SETTINGS_REVISION,
  writeSignInRequired,
} from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { assertAdministratorRemains } from "./administrators.ts";
import { joiningDomains } from "./admission.ts";
import { SIGN_IN_LOCK } from "./sign-in-providers.ts";
import type { UserSubject } from "./subject.ts";

/**
 * Requiring single sign-on. While it is required, password sign-in,
 * invitation links, and reset links stop for everyone; the server's
 * recovery command still makes a link that works. It is turned on only by
 * an administrator whose session began through an enabled provider, with
 * which they have shown that sign-in works.
 */

/** How many of the people who could not sign in are named. */
const STRANDED_SHOWN = 20;

/** Why `subject` cannot require single sign-on now, or null when they can. */
async function cannotRequire(
  executor: Executor,
  subject: UserSubject,
): Promise<SignInSettings["cannotRequire"]> {
  const enabled = await executor
    .select({ id: signInProviders.id })
    .from(signInProviders)
    .where(eq(signInProviders.enabled, true));
  if (enabled.length === 0) return "no-provider";
  const [session] =
    subject.sessionId === null
      ? []
      : await executor
          .select({ method: sessions.method })
          .from(sessions)
          .where(eq(sessions.id, subject.sessionId));
  if (!session || !enabled.some((provider) => provider.id === session.method)) {
    return "not-through-provider";
  }
  return null;
}

/**
 * Active people who could not sign in if single sign-on were required, as
 * far as Novi can tell: they have no identity at an enabled provider, and
 * no enabled provider would join their account by its address, by the rule
 * a sign-in is decided with (`addressStanding`). What cannot be known until
 * they try is taken to go well: that a provider whose kind can say an
 * address is verified says so, and that a claim it requires holds.
 */
async function stranded(
  services: Pick<Services, "signIn">,
  executor: Executor,
): Promise<SignInSettings["stranded"]> {
  const providers = await executor
    .select({ type: signInProviders.type, admission: signInProviders.admission })
    .from(signInProviders)
    .where(eq(signInProviders.enabled, true));
  const joining = [
    ...new Set(
      providers.flatMap((provider) => {
        const kind = services.signIn.redirect(provider.type);
        return kind ? joiningDomains(provider.admission.rules, kind) : [];
      }),
    ),
  ];
  const where = and(
    eq(users.active, true),
    sql`not exists (
      select 1 from identities i join sign_in_providers p on p.id = i.provider_id
      where i.user_id = ${users.id} and p.enabled
    )`,
    // An address joins only the account that has it verified.
    sql`not (${users.emailVerified} and lower(split_part(${users.email}, '@', 2)) = any(${sql.param(joining)}::text[]))`,
  );
  const people = await executor
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(where)
    .orderBy(asc(byBytes(users.sortKey)), asc(users.id))
    .limit(STRANDED_SHOWN);
  const [counted] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(users)
    .where(where);
  return { people, total: counted?.total ?? 0 };
}

async function describe(
  services: Pick<Services, "signIn">,
  executor: Executor,
  subject: UserSubject,
): Promise<SignInSettings> {
  const required = await readSignInRequired(executor);
  return {
    required,
    revision: await readCounter(executor, SIGN_IN_SETTINGS_REVISION),
    cannotRequire: required ? null : await cannotRequire(executor, subject),
    stranded: await stranded(services, executor),
  };
}

export function readSignInSettings(
  services: Services,
  subject: UserSubject,
): Promise<SignInSettings> {
  return services.db.transaction((tx) => describe(services, tx, subject), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export async function updateSignInSettings(
  services: Services,
  actor: Actor & { subject: UserSubject },
  input: { revision: number; required: boolean },
): Promise<SignInSettings> {
  return transaction(services.db, async (tx) => {
    // The same lock as turning providers off, so the last one cannot go as this is turned on.
    await tx.execute(sql`select pg_advisory_xact_lock(${SIGN_IN_LOCK})`);
    const current = await readSignInRequired(tx);
    if (input.required && !current) {
      const reason = await cannotRequire(tx, actor.subject);
      if (reason === "no-provider") {
        throw new NoviError(
          "conflict",
          "Enable a sign-in provider before requiring single sign-on.",
        );
      }
      if (reason === "not-through-provider") {
        throw new NoviError(
          "forbidden",
          "Sign in through an enabled provider first, so you know it works, then require single sign-on.",
        );
      }
      // No password is a way in once it is required: counted with whatever else changes at once.
      await assertAdministratorRemains(
        tx,
        { requiresSingleSignOn: true },
        "Requiring single sign-on",
        "make someone who signs in through an enabled provider an administrator",
      );
    }
    await writeSignInRequired(tx, input, {
      userId: actor.subject.userId,
      at: services.clock.now(),
    });
    if (current !== input.required) {
      await audit(services, tx, actor, {
        action: input.required ? "sign-in.require" : "sign-in.stop-requiring",
        entityType: "settings",
        entityId: null,
      });
    }
    return describe(services, tx, actor.subject);
  });
}
