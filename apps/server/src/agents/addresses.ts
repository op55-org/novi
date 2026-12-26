import { isLoopbackName } from "@novi/connectors";

/**
 * Where agents reach this installation, made from the address people open
 * it at (`NOVI_SITE_URL`): the endpoint, and what an app that connects by
 * signing in calls on the way there.
 */

/** Where the endpoint is, and where its protected resource metadata is (RFC 9728). */
export function mcpAddresses(site: string): { resource: string; metadata: string } {
  return {
    resource: new URL("/mcp", site).toString(),
    metadata: new URL("/.well-known/oauth-protected-resource/mcp", site).toString(),
  };
}

/** The paths of Novi as the authorization server of its own endpoint. */
export const AUTHORIZATION_PATHS = {
  /** Where a person's browser is sent by an app that asks to connect. */
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  register: "/oauth/register",
  revoke: "/oauth/revoke",
  /** What the server says of itself (RFC 8414), at the path its issuer gives. */
  metadata: "/.well-known/oauth-authorization-server",
} as const;

/** The authorization server's identifier: the site's origin, exactly as every answer names it. */
export function authorizationIssuer(site: { origin: string }): string {
  return site.origin;
}

/**
 * Whether apps can connect by signing in at this address: only where what
 * is sent cannot be read on the way. Every revision of the protocol says
 * "All authorization server endpoints MUST be served over HTTPS"; plain
 * `http` is taken on this computer alone, for trying Novi out.
 */
export function signingInPossible(site: { origin: string; secure: boolean }): boolean {
  return site.secure || isLoopbackName(new URL(site.origin).hostname);
}
