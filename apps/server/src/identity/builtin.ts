import { createLdapProvider } from "./ldap/provider.ts";
import { createOidcProvider } from "./oidc/provider.ts";
import { passwordProvider, type SignInProvider } from "./providers.ts";
import { createProxyProvider } from "./proxy/provider.ts";
import { createSamlProvider } from "./saml/provider.ts";

/**
 * The sign-in providers every server has: passwords, and the kinds an
 * administrator can set up. A kind is added by its own folder and one
 * entry here; nothing else names it.
 */
export function builtinSignInProviders(): SignInProvider[] {
  return [
    passwordProvider,
    createOidcProvider(),
    createSamlProvider(),
    createLdapProvider(),
    createProxyProvider(),
  ];
}
