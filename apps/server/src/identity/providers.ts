import type { Json } from "@novi/core";
import { eq } from "drizzle-orm";
import { users } from "../db/schema.ts";
import type { Services } from "../services.ts";
import type { Subject } from "./subject.ts";

/**
 * Sign-in providers come in three shapes behind one registry:
 *
 * | Shape | Signs in by | Examples |
 * | --- | --- | --- |
 * | `credentials` | A form the sign-in page posts | Passwords; later LDAP |
 * | `redirect` | Sending the browser to the provider and back | OpenID Connect; later SAML |
 * | `per-request` | Reading each request | Later: API keys, a trusted proxy header |
 *
 * The registry holds implementations. A redirect provider's configured
 * instances (issuer, client, admission rules) are rows of
 * `sign_in_providers`; the implementation is chosen by the row's `type`.
 */

/** Checks credentials a person typed. */
export interface CredentialsProvider {
  shape: "credentials";
  /** Its id in `SignInMethod` and in sessions' `method`: `password`. */
  id: string;
  displayName: string;
  /**
   * The account the credentials belong to, or null. Must take about as long
   * for an unknown account as for a wrong secret.
   */
  authenticate(
    services: Services,
    input: { identifier: string; secret: string },
  ): Promise<{ userId: string } | null>;
}

/** What a redirect provider learned about the person at the end of a sign-in. */
export interface ExternalIdentity {
  /** The provider's stable id for the person; with the provider, it identifies them. */
  subject: string;
  email: string | null;
  name: string | null;
  /** Every claim, for admission rules and group and attribute mappings. */
  claims: Record<string, Json>;
}

/** A configured redirect provider, as its implementation receives it. */
export interface RedirectProviderConfig {
  id: string;
  slug: string;
  settings: Record<string, Json>;
  /** The decrypted client secret, if it has one. */
  secret: string | null;
}

/**
 * Sends the browser to a provider and checks what comes back. The server
 * keeps each attempt as a single-use sign-in transaction bound to the
 * browser; the implementation supplies the protocol.
 */
export interface RedirectProvider {
  shape: "redirect";
  /** The `type` of `sign_in_providers` rows it serves: `oidc`. */
  type: string;
  displayName: string;
  /** Where to send the browser, given the transaction's state, nonce, and PKCE verifier. */
  begin(
    services: Services,
    provider: RedirectProviderConfig,
    attempt: { state: string; nonce: string; verifier: string; callbackUrl: string },
  ): Promise<{ redirectUrl: string }>;
  /** Checks the callback against the transaction and returns who signed in. */
  complete(
    services: Services,
    provider: RedirectProviderConfig,
    attempt: { callbackUrl: URL; nonce: string; verifier: string; redirectUri: string },
  ): Promise<ExternalIdentity>;
}

/** Recognizes a caller from each request, without a session. */
export interface PerRequestProvider {
  shape: "per-request";
  id: string;
  /** The subject the request authenticates as, or null to leave it to sessions. */
  authenticate(services: Services, request: Request): Promise<Subject | null>;
}

export type SignInProvider = CredentialsProvider | RedirectProvider | PerRequestProvider;

export interface SignInRegistry {
  register(provider: SignInProvider): void;
  credentials(id: string): CredentialsProvider | undefined;
  redirect(type: string): RedirectProvider | undefined;
  perRequest(): PerRequestProvider[];
  list(): SignInProvider[];
}

export function createSignInRegistry(): SignInRegistry {
  const credentials = new Map<string, CredentialsProvider>();
  const redirect = new Map<string, RedirectProvider>();
  const perRequest = new Map<string, PerRequestProvider>();
  return {
    register(provider) {
      const [map, key] =
        provider.shape === "credentials"
          ? [credentials as Map<string, SignInProvider>, provider.id]
          : provider.shape === "redirect"
            ? [redirect as Map<string, SignInProvider>, provider.type]
            : [perRequest as Map<string, SignInProvider>, provider.id];
      if (map.has(key))
        throw new Error(`A ${provider.shape} sign-in provider "${key}" is already registered.`);
      map.set(key, provider);
    },
    credentials: (id) => credentials.get(id),
    redirect: (type) => redirect.get(type),
    perRequest: () => [...perRequest.values()],
    list: () => [...credentials.values(), ...redirect.values(), ...perRequest.values()],
  };
}

/** Email and password, checked against the scrypt hash stored with the person. */
export const passwordProvider: CredentialsProvider = {
  shape: "credentials",
  id: "password",
  displayName: "Email and password",
  async authenticate(services, { identifier, secret }) {
    const email = identifier.trim().toLowerCase();
    const [user] = await services.db
      .select({ id: users.id, passwordHash: users.passwordHash, active: users.active })
      .from(users)
      .where(eq(users.email, email));
    if (!user?.active || user.passwordHash === null) {
      await services.passwords.burn(secret);
      return null;
    }
    const result = await services.passwords.verify(secret, user.passwordHash);
    if (!result.ok) return null;
    if (result.needsRehash) {
      const passwordHash = await services.passwords.hash(secret);
      await services.db
        .update(users)
        .set({ passwordHash, updatedAt: services.clock.now() })
        .where(eq(users.id, user.id));
    }
    return { userId: user.id };
  },
};
