import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import type { Config } from "../config.ts";
import type { AppEnv } from "../http/router.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
import { sessionCookieName } from "./sessions.ts";

/**
 * The cookies sign-in sets: the session's, and the one that binds a sign-in
 * through a provider to the browser that began it. Over HTTPS both are
 * `__Host-` cookies (no `Domain`, path `/`, `Secure`); over plain http, as
 * on a loopback address, they have no prefix, which browsers would refuse.
 */

/**
 * The session cookie of a session just started, lasting as long as the
 * session: counted from now, so the browser's clock and no server's decide
 * when it goes.
 */
export function setSessionCookie(
  c: Context<AppEnv>,
  services: Pick<Services, "config">,
  signedIn: SignedIn,
): void {
  const secure = services.config.site.secure;
  setCookie(c, sessionCookieName(secure), signedIn.token, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure,
    maxAge: Math.max(0, Math.floor(signedIn.lifetimeMs / 1000)),
  });
}

export function clearSessionCookie(c: Context<AppEnv>, config: Config): void {
  deleteCookie(c, sessionCookieName(config.site.secure), {
    path: "/",
    secure: config.site.secure,
  });
}

/**
 * `/`, as `__Host-` requires. Only the callback reads the binding cookie,
 * but a cookie with a narrower path could not be `__Host-`, and without it
 * a sibling host can set one for this site's parent domain.
 */
const BINDING_PATH = "/";

/**
 * The binding cookie of the attempt with this `state`: named from a hash
 * of the state, so attempts begun in two tabs keep a cookie each. Over
 * HTTPS it is `__Host-`: the browser takes it only from this host, `Secure`,
 * with no `Domain` and the path `/`, so no other host (a sibling under the
 * same parent domain) can plant its own attempt's cookie in a victim's
 * browser and have the victim complete the attacker's sign-in.
 */
export function bindingCookieName(secure: boolean, state: string): string {
  return `${secure ? "__Host-" : ""}novi_sign_in_${hashToken(state).slice(0, 16)}`;
}

/**
 * Binds an attempt to this browser: `HttpOnly`, `Secure` and host-only
 * over HTTPS, for the attempt's lifetime. `SameSite=Lax`, which a browser
 * sends when the provider redirects it back; for a provider whose page
 * posts the answer (`crossSitePost`) `SameSite=None`, which it needs to
 * send a cookie with a post from another site and takes only with
 * `Secure`. Sent so, the cookie gives another site nothing: it is a random
 * value that counts only beside the state of the attempt it was made for.
 * Over plain http such an answer finds its cookie only from the same site.
 */
export function setBindingCookie(
  c: Context<AppEnv>,
  config: Config,
  state: string,
  value: string,
  { maxAgeSeconds, crossSitePost }: { maxAgeSeconds: number; crossSitePost: boolean },
): void {
  const secure = config.site.secure;
  setCookie(c, bindingCookieName(secure, state), value, {
    path: BINDING_PATH,
    httpOnly: true,
    sameSite: crossSitePost && secure ? "None" : "Lax",
    secure,
    maxAge: maxAgeSeconds,
  });
}

export function clearBindingCookie(c: Context<AppEnv>, config: Config, state: string): void {
  deleteCookie(c, bindingCookieName(config.site.secure, state), {
    path: BINDING_PATH,
    secure: config.site.secure,
  });
}
