import {
  authRoutes,
  groupRoutes,
  healthRoutes,
  meRoutes,
  NoviError,
  nameSortKey,
  type SignInMethod,
  userRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { renamePersonalCollection } from "../content/personal.ts";
import { OLDER_SERVER_MESSAGE, type Readiness } from "../db/database.ts";
import { users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { whileWaited } from "../db/waited.ts";
import type { Router } from "../http/router.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings, readSignInRequired } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { answerTakenSession, liveTokenCount } from "./access-tokens.ts";
import {
  changePassword,
  completePersonLink,
  completeSetup,
  describeMe,
  hasUsers,
  signInWithPassword,
  ssoRequired,
} from "./accounts.ts";
import { arrivingMethod, staySignedOut } from "./arrival.ts";
import { disconnectIdentity } from "./connections.ts";
import { clearSessionCookie } from "./cookies.ts";
import {
  addMember,
  createGroup,
  deleteGroup,
  listGroups,
  listMembers,
  removeMember,
  updateGroup,
} from "./groups.ts";
import { findPersonLink } from "./links.ts";
import {
  attributeNames,
  getUser,
  inviteUser,
  listUsers,
  passwordResetLink,
  reinviteUser,
  signOutUserEverywhere,
  updateUser,
} from "./people.ts";
import { registerProviderRoutes } from "./provider-routes.ts";
import { previewRemoval, removePerson } from "./removal.ts";
import { endSession, endUserSessions } from "./sessions.ts";
import { signedInMe } from "./signed-in.ts";
import { waysIn } from "./ways-in.ts";

/** Health, setup, sign-in, the signed-in person, people, and groups. */

/** The ways to sign in that need nothing of the request: passwords, and providers. */
async function signInMethods(services: Services): Promise<SignInMethod[]> {
  // While single sign-on is required, the sign-in page offers only providers.
  const required = await readSignInRequired(services.db);
  const passwords = required ? undefined : services.signIn.password();
  const methods: SignInMethod[] = passwords
    ? [{ id: passwords.id, name: passwords.displayName, shape: "credentials" }]
    : [];
  for (const { id, name, type } of await waysIn(services, services.db)) {
    const kind = services.signIn.kind(type);
    if (kind?.shape === "redirect") methods.push({ id, name, shape: kind.shape });
    if (kind?.shape === "credentials") {
      methods.push({ id, name, shape: kind.shape, prompt: { name: kind.nameLabel } });
    }
  }
  return methods;
}

/**
 * How long readiness waits for the application database to answer, in
 * milliseconds: a server whose connections are all held cannot serve, and a
 * load balancer should stop sending it people.
 */
const READY_WITHIN_MS = 2_000;

/** Whether the server can serve, as `services.ready` says it within `ms`. */
async function readyWithin(services: Services, ms: number): Promise<Readiness> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ ok: false; reason: string }>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          ok: false,
          reason: `The application database did not answer this server within ${ms / 1000} seconds: its connections are all busy, or the database cannot be reached.`,
        }),
      ms,
    );
  });
  try {
    return await Promise.race([
      services.ready().catch(() => ({
        ok: false as const,
        reason: "This server cannot reach the application database.",
      })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerIdentityRoutes(router: Router, services: Services): void {
  router.publicRoute(healthRoutes.live, async () => ({ status: "live" as const }));

  router.publicRoute(healthRoutes.ready, async () => {
    const state = await readyWithin(services, READY_WITHIN_MS);
    if (!state.ok) {
      // Anyone may ask: which release and schema a newer one left is the log's to say.
      throw new NoviError(
        "unavailable",
        state.needs === undefined ? state.reason : OLDER_SERVER_MESSAGE,
      );
    }
    return { status: "ready" as const };
  });

  router.publicRoute(authRoutes.status, async ({ subject, session, c }) => {
    // Someone signed in is a user: only without one is there anything to ask.
    const setupRequired = subject === null && !(await hasUsers(services.db));
    const arriving = subject === null && !setupRequired ? await arrivingMethod(services, c) : null;
    const methods = await signInMethods(services);
    return {
      setupRequired,
      signedIn: subject !== null,
      siteName: (await readInstanceSettings(services.db)).siteName,
      methods: arriving ? [arriving, ...methods] : methods,
      ...(subject && session ? { me: await describeMe(services, subject, session.expiresAt) } : {}),
    };
  });

  router.publicRoute(authRoutes.setup, async ({ body, request, c }) =>
    signedInMe(services, c, await completeSetup(services, body, request)),
  );

  router.publicRoute(authRoutes.signIn, async ({ body, request, c }) =>
    signedInMe(services, c, await signInWithPassword(services, body, request)),
  );

  router.publicRoute(authRoutes.signOut, async ({ subject, session, request, c }) => {
    if (session && subject) {
      await transaction(services.db, async (tx) => {
        await endSession(tx, session.id);
        await audit(
          services,
          tx,
          { subject, request },
          {
            action: "session.sign-out",
            entityType: "user",
            entityId: subject.userId,
          },
        );
      });
    }
    clearSessionCookie(c, services.config);
    await staySignedOut(services, c);
    return { ok: true as const };
  });

  router.route(authRoutes.signOutEverywhere, async ({ subject, actor, body, c }) => {
    await transaction(services.db, async (tx) => {
      await endUserSessions(tx, subject.userId);
      // A person who thinks their session was taken ends what it could have made too, unless they say not to.
      const tokens = await answerTakenSession(
        tx,
        subject.userId,
        body.revokeTokens,
        services.clock.now(),
      );
      await audit(services, tx, actor, {
        action: "user.sign-out-everywhere",
        entityType: "user",
        entityId: subject.userId,
        details: tokens,
      });
    });
    clearSessionCookie(c, services.config);
    await staySignedOut(services, c);
    return { ok: true as const };
  });

  router.publicRoute(authRoutes.inspectLink, async ({ body }) => {
    const link = await findPersonLink(services, body.token);
    if (link.kind !== "recovery" && (await readSignInRequired(services.db))) throw ssoRequired();
    return {
      // A recovery link is a reset to the person who opens it.
      kind: link.kind === "recovery" ? ("password-reset" as const) : link.kind,
      email: link.email,
      name: link.name,
      expiresAt: link.expiresAt.toISOString(),
      // The link is the account: whoever holds it may set its password, and may know this.
      liveTokens: await liveTokenCount(services.db, link.userId, services.clock.now()),
    };
  });

  router.publicRoute(authRoutes.completeLink, async ({ body, request, c }) =>
    signedInMe(services, c, await completePersonLink(services, body, request)),
  );

  // -- The signed-in person ---------------------------------------------------

  router.route(meRoutes.get, async ({ subject, session }) =>
    describeMe(services, subject, session?.expiresAt ?? services.clock.now()),
  );

  router.route(meRoutes.update, async ({ subject, session, body, actor }) => {
    await transaction(services.db, async (tx) => {
      const now = services.clock.now();
      await tx
        .update(users)
        .set({
          name: body.name,
          sortKey: nameSortKey(body.name),
          revision: sql`${users.revision} + 1`,
          updatedAt: now,
        })
        .where(eq(users.id, subject.userId));
      await renamePersonalCollection(tx, now, { id: subject.userId, name: body.name });
      await audit(services, tx, actor, {
        action: "user.update",
        entityType: "user",
        entityId: subject.userId,
        details: { changed: ["name"] },
      });
    });
    return describeMe(
      services,
      { ...subject, name: body.name },
      session?.expiresAt ?? services.clock.now(),
    );
  });

  router.route(meRoutes.changePassword, async ({ subject, body, request, c }) =>
    signedInMe(services, c, await changePassword(services, subject, body, request)),
  );

  // -- People (administrators) ------------------------------------------------

  router.route(userRoutes.list, async ({ query, subject, c }) =>
    listUsers(whileWaited(services, c.req.raw.signal), subject, query),
  );
  router.route(userRoutes.attributes, async () => ({ names: await attributeNames(services) }));
  router.route(userRoutes.get, async ({ params }) => getUser(services, services.db, params.id));
  router.route(userRoutes.create, async ({ body, actor }) => inviteUser(services, actor, body));
  router.route(userRoutes.update, async ({ params, body, actor }) =>
    updateUser(services, actor, params.id, body),
  );
  router.route(userRoutes.invite, async ({ params, actor }) =>
    reinviteUser(services, actor, params.id),
  );
  router.route(userRoutes.passwordReset, async ({ params, actor }) =>
    passwordResetLink(services, actor, params.id),
  );
  router.route(userRoutes.signOutEverywhere, async ({ params, actor }) => {
    await signOutUserEverywhere(services, actor, params.id);
    return { ok: true as const };
  });
  router.route(userRoutes.removePreview, async ({ params, subject }) =>
    previewRemoval(services, subject, params.id),
  );
  router.route(userRoutes.remove, async ({ params, body, actor }) => {
    await removePerson(services, actor, params.id, body);
    return { ok: true as const };
  });
  router.route(userRoutes.disconnect, async ({ params, actor }) =>
    disconnectIdentity(services, actor, params.id, params.providerId),
  );

  // -- Sign-in providers --------------------------------------------------------

  registerProviderRoutes(router, services);

  // -- Groups (administrators) ------------------------------------------------

  router.route(groupRoutes.list, async () => ({ groups: await listGroups(services) }));
  router.route(groupRoutes.create, async ({ body, actor }) => createGroup(services, actor, body));
  router.route(groupRoutes.update, async ({ params, body, actor }) =>
    updateGroup(services, actor, params.id, body),
  );
  router.route(groupRoutes.delete, async ({ params, actor }) => {
    await deleteGroup(services, actor, params.id);
    return { ok: true as const };
  });
  router.route(groupRoutes.members, async ({ params }) => ({
    members: await listMembers(services, params.id),
  }));
  router.route(groupRoutes.addMember, async ({ params, actor }) => {
    await addMember(services, actor, params.id, params.userId);
    return { ok: true as const };
  });
  router.route(groupRoutes.removeMember, async ({ params, actor }) => {
    await removeMember(services, actor, params.id, params.userId);
    return { ok: true as const };
  });
}
