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
import { asc, eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import type { Config } from "../config.ts";
import { renamePersonalCollection } from "../content/personal.ts";
import { signInProviders, users } from "../db/schema.ts";
import type { AppEnv, Router } from "../http/router.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import {
  changePassword,
  completePersonLink,
  completeSetup,
  describeMe,
  hasUsers,
  type SignedIn,
  signInWithPassword,
} from "./accounts.ts";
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
import { endSession, endUserSessions, sessionCookieName } from "./sessions.ts";
import { loadUserSubject } from "./subject.ts";

/** Health, setup, sign-in, the signed-in person, people, and groups. */

function setSessionCookie(c: Context<AppEnv>, services: Services, signedIn: SignedIn): void {
  const secure = services.config.site.secure;
  const remainingMs = signedIn.session.expiresAt.getTime() - services.clock.now().getTime();
  setCookie(c, sessionCookieName(secure), signedIn.token, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure,
    maxAge: Math.max(0, Math.floor(remainingMs / 1000)),
  });
}

function clearSessionCookie(c: Context<AppEnv>, config: Config): void {
  deleteCookie(c, sessionCookieName(config.site.secure), {
    path: "/",
    secure: config.site.secure,
  });
}

/** The answer of a route that just signed someone in. */
async function signedInMe(services: Services, c: Context<AppEnv>, signedIn: SignedIn) {
  setSessionCookie(c, services, signedIn);
  const subject = await loadUserSubject(services.db, signedIn.userId, signedIn.session.id);
  if (!subject) throw new NoviError("forbidden", "This account is deactivated.");
  return describeMe(services, subject, signedIn.session.expiresAt);
}

async function signInMethods(services: Services): Promise<SignInMethod[]> {
  const methods: SignInMethod[] = services.signIn
    .list()
    .filter((provider) => provider.shape === "credentials")
    .map((provider) => ({
      id: provider.id,
      name: provider.displayName,
      shape: "credentials" as const,
    }));
  const configured = await services.db
    .select({ id: signInProviders.id, type: signInProviders.type, name: signInProviders.name })
    .from(signInProviders)
    .where(eq(signInProviders.enabled, true))
    .orderBy(asc(signInProviders.name));
  for (const provider of configured) {
    if (services.signIn.redirect(provider.type)) {
      methods.push({ id: provider.id, name: provider.name, shape: "redirect" });
    }
  }
  return methods;
}

/**
 * How long readiness waits for the application database to answer, in
 * milliseconds: a server whose connections are all held cannot serve, and a
 * load balancer should stop sending it people.
 */
export const READY_WITHIN_MS = 2_000;

/** Whether the server can serve, as `services.ready` says it within `ms`. */
async function readyWithin(
  services: Services,
  ms: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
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
    if (!state.ok) throw new NoviError("unavailable", state.reason);
    return { status: "ready" as const };
  });

  router.publicRoute(authRoutes.status, async ({ subject }) => ({
    setupRequired: !(await hasUsers(services.db)),
    signedIn: subject !== null,
    siteName: (await readInstanceSettings(services.db)).siteName,
    methods: await signInMethods(services),
  }));

  router.publicRoute(authRoutes.setup, async ({ body, request, c }) =>
    signedInMe(services, c, await completeSetup(services, body, request)),
  );

  router.publicRoute(authRoutes.signIn, async ({ body, request, c }) =>
    signedInMe(services, c, await signInWithPassword(services, body, request)),
  );

  router.publicRoute(authRoutes.signOut, async ({ subject, session, request, c }) => {
    if (session && subject) {
      await services.db.transaction(async (tx) => {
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
    return { ok: true as const };
  });

  router.route(authRoutes.signOutEverywhere, async ({ subject, actor, c }) => {
    await services.db.transaction(async (tx) => {
      await endUserSessions(tx, subject.userId);
      await audit(services, tx, actor, {
        action: "user.sign-out-everywhere",
        entityType: "user",
        entityId: subject.userId,
      });
    });
    clearSessionCookie(c, services.config);
    return { ok: true as const };
  });

  router.publicRoute(authRoutes.inspectLink, async ({ body }) => {
    const link = await findPersonLink(services, body.token);
    return {
      kind: link.kind,
      email: link.email,
      name: link.name,
      expiresAt: link.expiresAt.toISOString(),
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
    await services.db.transaction(async (tx) => {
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

  router.route(userRoutes.list, async ({ query, subject }) => listUsers(services, subject, query));
  router.route(userRoutes.attributes, async () => ({ names: await attributeNames(services) }));
  router.route(userRoutes.get, async ({ params }) => getUser(services.db, params.id));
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
