import { createOidcProvider } from "./oidc/provider.ts";
import { passwordProvider, type SignInProvider } from "./providers.ts";

const BUILTIN: readonly SignInProvider[] = [passwordProvider, createOidcProvider()];

/**
 * The sign-in providers every server has: passwords, and the kinds of
 * provider that redirect; the same ones each time. A kind is added by its
 * own folder and one entry above; nothing else names it.
 */
export const builtinSignInProviders = (): SignInProvider[] => [...BUILTIN];
