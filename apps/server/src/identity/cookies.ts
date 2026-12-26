import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import type { Config } from "../config.ts";
import type { AppEnv } from "../http/router.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
import { namesLoopback } from "./outbound.ts";
import { sessionCookieName } from "./sessions.ts";

/**
 * The cookies sign-in sets: the session's, the one that binds a sign-in
 * through a provider to the browser that began it, and the one that says
 * its person signed out of a browser whose requests sign them in by
 * themselves. Over HTTPS all are
 * `__Host-` cookies (no `Domain`, path `/`, `Secure`); over plain http, as
 * on a loopback address, they have no prefix, which browsers would refuse.
 */

/**
 * How long the cookie of a session with `lifetimeMs` left lasts, in the
 * whole seconds a cookie's age is given in, so it never outlives the
 * session. At none the browser keeps no cookie, so there is no session to
 * start.
 */
export const cookieSeconds = (lifetimeMs: number): number =>
  Math.max(0, Math.floor(lifetimeMs / 1000));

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
    maxAge: cookieSeconds(signedIn.lifetimeMs),
  });
}

export function clearSessionCookie(c: Context<AppEnv>, config: Config): void {
  deleteCookie(c, sessionCookieName(config.site.secure), {
    path: "/",
    secure: config.site.secure,
  });
}

export const signedOutCookieName = (secure: boolean) => `${secure ? "__Host-" : ""}novi_signed_out`;

/** Remembers, until the browser closes, that its person signed out. It says nothing but that. */
export function setSignedOutCookie(c: Context<AppEnv>, config: Config): void {
  const { secure } = config.site;
  setCookie(c, signedOutCookieName(secure), "1", {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure,
  });
}

export function clearSignedOutCookie(c: Context<AppEnv>, config: Config): void {
  const { secure } = config.site;
  deleteCookie(c, signedOutCookieName(secure), { path: "/", secure });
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
 * Over plain http such an answer finds its cookie only from the same site
 * (`cannotPostBack`).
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

/**
 * Why no one could come back to this server from the provider's `page`,
 * which posts the answer of a provider named `provider`, in words that say
 * what to do; null when they can. What a kind that answers so says as its
 * `cannotUse`: over plain http the browser keeps the binding cookie from a
 * form posted by another site. One is tried on this machine all the same,
 * from the same site as Novi: also over plain http, and at the same host
 * as written, its port aside (`localhost` and `127.0.0.1` are two sites).
 */
export function cannotPostBack(config: Config, provider: string, page: URL): string | null {
  const { origin, secure } = config.site;
  if (secure) return null;
  const novi = new URL(origin);
  if (!namesLoopback(novi.hostname)) {
    return `People could not come back from a ${provider} provider to ${origin}: browsers let its page send them on to Novi only over https. Give Novi an https address, and set NOVI_SITE_URL to it.`;
  }
  if (page.protocol === novi.protocol && page.hostname === novi.hostname) return null;
  return `People could not come back from ${page.origin} to ${origin}: while Novi's address is not https, browsers let a ${provider} provider's page send them on only from http://${novi.hostname}. Give Novi an https address, and set NOVI_SITE_URL to it; or, for a provider on this machine, use its address at ${novi.hostname}.`;
}

export function clearBindingCookie(c: Context<AppEnv>, config: Config, state: string): void {
  deleteCookie(c, bindingCookieName(config.site.secure, state), {
    path: BINDING_PATH,
    secure: config.site.secure,
  });
}
