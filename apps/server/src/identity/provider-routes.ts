import { authRoutes, signInProviderRoutes, signInSettingsRoutes } from "@novi/core";
import type { Router } from "../http/router.ts";
import type { Services } from "../services.ts";
import { continueThrough } from "./arrival.ts";
import { signInWithCredentials } from "./credentials.ts";
import { beginAttempt, beginTrial, bindAttempt, completeTrial } from "./redirect.ts";
import { readSignInSettings, updateSignInSettings } from "./requirement.ts";
import {
  checkProvider,
  createProvider,
  deleteProvider,
  getProvider,
  listKinds,
  listProviders,
  providerImpact,
  setProviderEnabled,
  updateProvider,
} from "./sign-in-providers.ts";
import { signedInMe } from "./signed-in.ts";
import { tryHere } from "./trial.ts";

/**
 * Signing in through providers, one route for each shape a kind may have,
 * and the administrator's screens for setting them up. The callback a
 * provider sends the browser back to is not an API route; it is mounted by
 * `mountSignInCallback` (`redirect.ts`).
 */
export function registerProviderRoutes(router: Router, services: Services): void {
  router.publicRoute(authRoutes.startProvider, async ({ params, body, request, c }) => {
    const begun = await beginAttempt(services, {
      providerId: params.id,
      purpose: "sign-in",
      userId: null,
      next: body.next,
      request,
    });
    bindAttempt(c, services, begun);
    return { redirectUrl: begun.redirectUrl };
  });

  router.publicRoute(authRoutes.signInThrough, async ({ params, body, request, c }) =>
    signedInMe(services, c, await signInWithCredentials(services, params.id, body, request)),
  );
  router.publicRoute(authRoutes.continueThrough, async ({ params, body, c }) =>
    signedInMe(services, c, await continueThrough(services, c, params.id, body.asked)),
  );

  router.route(signInProviderRoutes.kinds, async () => ({ kinds: await listKinds(services) }));
  router.route(signInProviderRoutes.list, async () => ({
    providers: await listProviders(services),
  }));
  router.route(signInProviderRoutes.get, async ({ params }) => getProvider(services, params.id));
  router.route(signInProviderRoutes.create, async ({ body, actor }) =>
    createProvider(services, actor, body),
  );
  router.route(signInProviderRoutes.update, async ({ params, body, actor }) =>
    updateProvider(services, actor, params.id, body),
  );
  router.route(signInProviderRoutes.impact, async ({ params, subject }) =>
    providerImpact(services, params.id, subject.type === "user" ? subject.sessionId : null),
  );
  router.route(signInProviderRoutes.setEnabled, async ({ params, body, actor }) =>
    setProviderEnabled(services, actor, params.id, body.enabled),
  );
  router.route(signInProviderRoutes.delete, async ({ params, actor }) => {
    await deleteProvider(services, actor, params.id);
    return { ok: true as const };
  });
  router.route(signInProviderRoutes.check, async ({ body }) => checkProvider(services, body));
  router.route(signInProviderRoutes.startTrial, async ({ params, body, subject, request, c }) => {
    const begun = await beginTrial(services, subject, params.id, body.revision, request);
    bindAttempt(c, services, begun);
    return { redirectUrl: begun.redirectUrl };
  });
  router.route(signInProviderRoutes.tryHere, async ({ params, body, actor, c }) =>
    tryHere(services, actor, params.id, body, c),
  );
  router.route(signInProviderRoutes.completeTrial, async ({ params, body, actor }) =>
    completeTrial(services, actor, params.id, body.response),
  );

  router.route(signInSettingsRoutes.get, async ({ subject }) =>
    readSignInSettings(services, subject),
  );
  router.route(signInSettingsRoutes.update, async ({ body, actor }) =>
    updateSignInSettings(services, actor, body),
  );
}
