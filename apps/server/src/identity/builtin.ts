import { novisOwn } from "@novi/core";
import { createOidcProvider } from "./oidc/provider.ts";
import { passwordProvider, type SignInProvider } from "./providers.ts";

/**
 * The sign-in providers every server has: passwords, and the kinds of
 * provider that redirect. A kind is added by its own folder and one entry
 * here; nothing else names it.
 */
export function builtinSignInProviders(): SignInProvider[] {
  return novisOwn([passwordProvider, createOidcProvider()]);
}
