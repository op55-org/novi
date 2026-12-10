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
 * through a provider to the browser that began it.
 */

export function setSessionCookie(
  c: Context<AppEnv>,
  services: Pick<Services, "config" | "clock">,
  signedIn: SignedIn,
): void {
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

export function clearSessionCookie(c: Context<AppEnv>, config: Config): void {
  deleteCookie(c, sessionCookieName(config.site.secure), {
    path: "/",
    secure: config.site.secure,
  });
}

/** Only the callback, under `/auth/`, reads the binding cookie. */
const BINDING_PATH = "/auth";

/**
 * The binding cookie of the attempt with this `state`: named from a hash
 * of the state, so attempts begun in two tabs keep a cookie each.
 */
export function bindingCookieName(secure: boolean, state: string): string {
  return `${secure ? "__Secure-" : ""}novi_sign_in_${hashToken(state).slice(0, 16)}`;
}

/**
 * Binds an attempt to this browser: `HttpOnly`, `SameSite=Lax` (sent when
 * the provider sends the browser back), `Secure` over HTTPS, for the
 * attempt's lifetime.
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
