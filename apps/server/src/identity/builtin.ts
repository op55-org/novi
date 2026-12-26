import { createLdapProvider } from "./ldap/provider.ts";
import { createOidcProvider } from "./oidc/provider.ts";
import { passwordProvider, type SignInProvider } from "./providers.ts";
import { createProxyProvider } from "./proxy/provider.ts";
import { createSamlProvider } from "./saml/provider.ts";

const BUILTIN: readonly SignInProvider[] = [
  passwordProvider,
  createOidcProvider(),
  createSamlProvider(),
  createLdapProvider(),
  createProxyProvider(),
];

/**
 * The sign-in providers every server has: passwords, and the kinds an
 * administrator can set up; the same ones each time, for every app of one
 * process, so whatever one keeps between calls it keeps by the `services`
 * that asked. A kind is added by its own folder and one entry above;
 * nothing else names it.
 */
export const builtinSignInProviders = (): SignInProvider[] => [...BUILTIN];
