import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type Me,
  NoviError,
  nameSortKey,
  newId,
  type UserAttributes,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { grantStartingContent } from "../access/grants.ts";
import { createPersonalCollection } from "../content/personal.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import {
  groups,
  identities,
  MANUAL_ORIGIN,
  memberships,
  sessions,
  signInProviders,
  users,
  userTokens,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { readSignInRequired, writeInstanceSettings } from "../services/settings.ts";
import type { RequestInfo, Services } from "../services.ts";
import { consumeLink, findPersonLink, isLiveLink, issueLink, revokePersonLinks } from "./links.ts";
import { passwordProvider } from "./providers.ts";
import {
  SETUP_PER_ADDRESS,
  SIGN_IN_PER_ACCOUNT,
  SIGN_IN_PER_ADDRESS,
  takeAttempt,
} from "./rate-limit.ts";
import { createSession, endUserSessions, type SessionInfo } from "./sessions.ts";
import type { UserSubject } from "./subject.ts";

/**
 * Accounts: setup, sign-in, one-time links, and the signed-in person's own
 * changes. Each flow that signs someone in returns a new session's token for
 * the route to put in the cookie.
 */

/** A session just started: its token goes in the cookie and nowhere else. */
export interface SignedIn {
  userId: string;
  token: string;
  session: SessionInfo;
}

/** The refusal of a password, or a link that sets one, while single sign-on is required. */
export const ssoRequired = () =>
  new NoviError(
    "forbidden",
    "Single sign-on is required here: sign in through your organization's provider instead.",
  );

/** Serializes setup attempts across servers; an arbitrary constant. */
const SETUP_LOCK = 7_366_840_112;

const userActor = (userId: string, request: RequestInfo | null) => ({
  subject: { type: "user" as const, userId },
  request,
});

/** Whether any person exists yet. */
export async function hasUsers(executor: Executor): Promise<boolean> {
  const [row] = await executor.select({ id: users.id }).from(users).limit(1);
  return row !== undefined;
}

/**
 * Makes a setup link if no one has set the installation up yet, for the
 * server to print at startup. Each start makes a new link; any link made
 * before still works until setup is done.
 */
export async function ensureSetupLink(services: Services): Promise<string | null> {
  if (await hasUsers(services.db)) return null;
  const { url } = await issueLink(services, services.db, {
    kind: "setup",
    userId: null,
    createdBy: null,
  });
  return url;
}

/**
 * Adds a person: their row, their personal collection, and any groups.
 * Fails with `conflict` when the email is taken.
 */
export async function insertUser(
  services: Pick<Services, "clock">,
  executor: Executor,
  input: {
    email: string;
    name: string;
    passwordHash: string | null;
    attributes?: UserAttributes;
    groupIds?: readonly string[];
    grantedBy: string | null;
  },
): Promise<{ userId: string; personalCollectionId: string }> {
  const now = services.clock.now();
  const userId = newId(now.getTime());
  try {
    await executor.insert(users).values({
      id: userId,
      email: input.email,
      name: input.name,
      sortKey: nameSortKey(input.name),
      passwordHash: input.passwordHash,
      attributes: input.attributes ?? {},
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new NoviError("conflict", `Someone with the email ${input.email} already exists.`);
    }
    throw error;
  }
  const personalCollectionId = await createPersonalCollection(executor, now, {
    id: userId,
    name: input.name,
  });
  const groupIds = [...new Set(input.groupIds ?? [])].filter((id) => id !== EVERYONE_GROUP_ID);
  if (groupIds.length > 0) {
    const found = await executor
      .select({ id: groups.id })
      .from(groups)
      .where(inIds(groups.id, groupIds));
    if (found.length !== groupIds.length) {
      throw new NoviError("invalid-request", "One of the chosen groups does not exist.");
    }
    await executor.insert(memberships).values(
      groupIds.map((groupId) => ({
        groupId,
        userId,
        origin: MANUAL_ORIGIN,
        grantedBy: input.grantedBy,
        createdAt: now,
      })),
    );
  }
  return { userId, personalCollectionId };
}

/**
 * Creates the first administrator and closes setup in one transaction. Two
 * attempts at once are serialized by a lock, and the second finds a person
 * already there and is refused.
 */
export async function completeSetup(
  services: Services,
  input: { token: string; email: string; name: string; password: string; siteName?: string },
  request: RequestInfo,
): Promise<SignedIn> {
  // Counted, and the link itself checked, before the (deliberately slow) hashing,
  // so a stranger cannot make the server hash for free.
  await takeAttempt(services, SETUP_PER_ADDRESS, request.ipAddress ?? "unknown");
  if (await hasUsers(services.db)) {
    throw new NoviError("conflict", "Novi is already set up. Sign in instead.");
  }
  if (!(await isLiveLink(services, input.token, ["setup"]))) {
    throw new NoviError(
      "not-found",
      "This setup link is not valid. Use the newest link the server printed.",
    );
  }
  const passwordHash = await services.passwords.hash(input.password);
  return transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SETUP_LOCK})`);
    if (await hasUsers(tx)) {
      throw new NoviError("conflict", "Novi is already set up. Sign in instead.");
    }
    await consumeLink(services, tx, input.token, ["setup"]);
    await tx.delete(userTokens).where(eq(userTokens.kind, "setup"));
    const { userId } = await insertUser(services, tx, {
      email: input.email,
      name: input.name,
      passwordHash,
      groupIds: [ADMIN_GROUP_ID],
      grantedBy: null,
    });
    await grantStartingContent(tx, services.clock.now());
    if (input.siteName !== undefined) {
      await writeInstanceSettings(
        tx,
        { siteName: input.siteName },
        { userId, at: services.clock.now() },
      );
    }
    const started = await createSession(services, tx, userId, passwordProvider.id, request);
    await audit(services, tx, userActor(userId, request), {
      action: "instance.setup",
      entityType: "user",
      entityId: userId,
    });
    return { userId, ...started };
  });
}

/**
 * Signs in with an email and password. Refused with `rate-limited` after
 * too many failures for the account or from the address, and with
 * `unauthenticated` (saying nothing of which part was wrong) otherwise.
 */
export async function signInWithPassword(
  services: Services,
  input: { email: string; password: string },
  request: RequestInfo,
): Promise<SignedIn> {
  const provider = services.signIn.credentials(passwordProvider.id);
  if (!provider) {
    throw new NoviError("unsupported", "Signing in with a password is turned off here.");
  }
  if (await readSignInRequired(services.db)) throw ssoRequired();
  const account = input.email.trim().toLowerCase();
  const address = request.ipAddress ?? "unknown";
  // Each attempt is counted before the password is hashed, so attempts made at once cannot
  // get past the limit together; a success gives back its own attempt and no other.
  const perAccount = await takeAttempt(services, SIGN_IN_PER_ACCOUNT, account);
  const perAddress = await takeAttempt(services, SIGN_IN_PER_ADDRESS, address);
  const result = await provider.authenticate(services, {
    identifier: account,
    secret: input.password,
  });
  // The session starts only if the password checked is still the person's, under their row's lock.
  const signedIn =
    result === null
      ? null
      : await transaction(services.db, async (tx) => {
          if (!(await result.confirm(tx))) return null;
          const started = await createSession(services, tx, result.userId, provider.id, request);
          await audit(services, tx, userActor(result.userId, request), {
            action: "session.sign-in",
            entityType: "user",
            entityId: result.userId,
            details: { method: provider.id },
          });
          return { userId: result.userId, ...started };
        });
  if (signedIn === null) {
    services.logger.info("A sign-in failed.", { requestId: request.requestId, ip: address });
    throw new NoviError(
      "unauthenticated",
      "That email and password do not match an active account. Check them and try again.",
    );
  }
  await perAccount.giveBack();
  await perAddress.giveBack();
  return signedIn;
}

/**
 * Sets a password from an invitation or reset link, ends the person's other
 * sessions, and signs them in.
 */
export async function completePersonLink(
  services: Services,
  input: { token: string; password: string },
  request: RequestInfo,
): Promise<SignedIn> {
  const link = await findPersonLink(services, input.token);
  // While single sign-on is required, only the recovery command's links set a password.
  if (link.kind !== "recovery" && (await readSignInRequired(services.db))) throw ssoRequired();
  if (!link.active) {
    throw new NoviError(
      "forbidden",
      "This account is deactivated. Ask an administrator to reactivate it.",
    );
  }
  const passwordHash = await services.passwords.hash(input.password);
  return transaction(services.db, async (tx) => {
    const used = await consumeLink(services, tx, input.token, [
      "invitation",
      "password-reset",
      "recovery",
    ]);
    if (used.kind !== "recovery" && (await readSignInRequired(tx))) throw ssoRequired();
    const userId = used.userId;
    if (userId === null) throw new NoviError("not-found", "This link has no person.");
    const [person] = await tx
      .select({ active: users.active })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!person?.active) {
      throw new NoviError(
        "forbidden",
        "This account is deactivated. Ask an administrator to reactivate it.",
      );
    }
    const now = services.clock.now();
    await tx.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, userId));
    await revokePersonLinks(tx, userId);
    await endUserSessions(tx, userId);
    const started = await createSession(services, tx, userId, passwordProvider.id, request);
    await audit(services, tx, userActor(userId, request), {
      action:
        used.kind === "invitation"
          ? "user.accept-invitation"
          : used.kind === "recovery"
            ? "user.recover"
            : "user.reset-password",
      entityType: "user",
      entityId: userId,
    });
    return { userId, ...started };
  });
}

/** Changes the signed-in person's password; every session ends and a new one starts. */
export async function changePassword(
  services: Services,
  subject: UserSubject,
  input: { currentPassword: string; newPassword: string },
  request: RequestInfo,
): Promise<SignedIn> {
  const [user] = await services.db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, subject.userId));
  if (!user?.passwordHash) {
    throw new NoviError(
      "invalid-request",
      "You sign in through a provider, so there is no password to change here.",
    );
  }
  if (await readSignInRequired(services.db)) throw ssoRequired();
  const check = await services.passwords.verify(input.currentPassword, user.passwordHash);
  if (!check.ok) {
    throw new NoviError("forbidden", "Your current password is not right.", {
      details: { field: "currentPassword" },
    });
  }
  const verified = user.passwordHash;
  const passwordHash = await services.passwords.hash(input.newPassword);
  return transaction(services.db, async (tx) => {
    // Written only over the password that was checked, under the row's lock.
    const changed = await tx
      .update(users)
      .set({ passwordHash, updatedAt: services.clock.now() })
      .where(
        and(eq(users.id, subject.userId), eq(users.passwordHash, verified), eq(users.active, true)),
      )
      .returning({ id: users.id });
    if (changed.length === 0) {
      throw new NoviError(
        "conflict",
        "Your password was changed while you were changing it. Sign in with the new one and try again.",
      );
    }
    await revokePersonLinks(tx, subject.userId);
    await endUserSessions(tx, subject.userId);
    const started = await createSession(services, tx, subject.userId, passwordProvider.id, request);
    await audit(
      services,
      tx,
      { subject, request },
      {
        action: "user.change-password",
        entityType: "user",
        entityId: subject.userId,
      },
    );
    return { userId: subject.userId, ...started };
  });
}

/**
 * Makes a one-hour password reset link for a locked-out person (the
 * `recovery-link` command, run by whoever runs the server). A deactivated
 * person is reactivated, since being locked out may mean exactly that.
 */
export async function recoveryLink(
  services: Services,
  email: string,
): Promise<{ url: string; expiresAt: Date }> {
  const [user] = await services.db
    .select({ id: users.id, active: users.active })
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()));
  if (!user) throw new NoviError("not-found", `No one has the email ${email}.`);
  return transaction(services.db, async (tx) => {
    if (!user.active) {
      await tx
        .update(users)
        .set({
          active: true,
          deactivatedAt: null,
          revision: sql`${users.revision} + 1`,
          updatedAt: services.clock.now(),
        })
        .where(eq(users.id, user.id));
    }
    // A recovery link: it works while single sign-on is required, as the way back in.
    const link = await issueLink(services, tx, {
      kind: "recovery",
      userId: user.id,
      createdBy: null,
    });
    await audit(
      services,
      tx,
      { subject: { type: "system" }, request: null },
      { action: "user.recovery-link", entityType: "user", entityId: user.id },
    );
    return { url: link.url, expiresAt: link.expiresAt };
  });
}

/** What `GET /api/v1/me` answers. */
export async function describeMe(
  services: Pick<Services, "db">,
  subject: UserSubject,
  sessionExpiresAt: Date,
): Promise<Me> {
  const [user] = await services.db
    .select({
      lastSignInAt: users.lastSignInAt,
      hasPassword: sql<boolean>`${users.passwordHash} is not null`,
    })
    .from(users)
    .where(eq(users.id, subject.userId));
  const providers = await services.db
    .select({ id: signInProviders.id, name: signInProviders.name })
    .from(identities)
    .innerJoin(signInProviders, eq(signInProviders.id, identities.providerId))
    .where(eq(identities.userId, subject.userId))
    .orderBy(signInProviders.name);
  const [session] =
    subject.sessionId === null
      ? []
      : await services.db
          .select({ method: sessions.method })
          .from(sessions)
          .where(eq(sessions.id, subject.sessionId));
  const required = await readSignInRequired(services.db);
  const hasPassword = user?.hasPassword ?? false;
  const sessionProvider = providers.find((provider) => provider.id === session?.method) ?? null;
  const groupRows = await services.db
    .select({ id: groups.id, name: groups.name })
    .from(groups)
    .where(inIds(groups.id, [...subject.groupIds]));
  const order = (id: string) => (id === EVERYONE_GROUP_ID ? 0 : id === ADMIN_GROUP_ID ? 1 : 2);
  groupRows.sort((a, b) => order(a.id) - order(b.id) || a.name.localeCompare(b.name));
  const admin = subject.isAdmin;
  return {
    user: {
      id: subject.userId,
      email: subject.email,
      name: subject.name,
      attributes: subject.attributes,
      personalCollectionId: subject.personalCollectionId,
      lastSignInAt: user?.lastSignInAt?.toISOString() ?? null,
    },
    groups: groupRows,
    isAdmin: admin,
    can: {
      manageDataSources: admin,
      managePeople: admin,
      managePermissions: admin,
      manageSettings: admin,
    },
    sessionExpiresAt: sessionExpiresAt.toISOString(),
    signIn: {
      canChangePassword: hasPassword && !required,
      password: hasPassword && !required,
      providers,
      sessionProvider,
    },
  };
}
