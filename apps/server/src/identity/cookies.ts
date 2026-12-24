import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import type { Config } from "../config.ts";
import type { AppEnv } from "../http/router.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";
import type { SignedIn } from "./accounts.ts";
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

export const signedOutCookieName = (secure: boolean) =>
  `${secure ? "__Host-" : ""}novi_signed_out`;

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
 * Binds an attempt to this browser: `HttpOnly`, `SameSite=Lax` (sent when
 * the provider sends the browser back), `Secure` and host-only over HTTPS,
 * for the attempt's lifetime.
 */
export function setBindingCookie(
  c: Context<AppEnv>,
  config: Config,
  state: string,
  value: string,
  maxAgeSeconds: number,
): void {
  setCookie(c, bindingCookieName(config.site.secure, state), value, {
    path: BINDING_PATH,
    httpOnly: true,
    sameSite: "Lax",
    secure: config.site.secure,
    maxAge: maxAgeSeconds,
  });
}

export function clearBindingCookie(c: Context<AppEnv>, config: Config, state: string): void {
  deleteCookie(c, bindingCookieName(config.site.secure, state), {
    path: BINDING_PATH,
    secure: config.site.secure,
  });
}
