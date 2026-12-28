import type { HostLookup } from "@novi/connectors";
import {
  emailSchema,
  type FormSpec,
  type FormValue,
  hasControlCharacters,
  type Json,
  NoviError,
  type ProviderCheck,
} from "@novi/core";
import type * as client from "openid-client";
import type { Services } from "../../services.ts";
import { mayReach, namesLoopback, type Outbound, outboundCause, outboundFor } from "../outbound.ts";
import {
  type ExternalIdentity,
  type ProviderConfig,
  type RedirectProvider,
  SignInError,
} from "../providers.ts";
import { exactJsonFrom, exactPayload } from "./exact.ts";
import { libraryFetch } from "./fetch.ts";
import { OIDC_PROBLEMS } from "./problems.ts";

/**
 * OpenID Connect, through `openid-client`: the authorization code flow with
 * PKCE (S256), `state`, and `nonce`, for a confidential client (with a
 * secret) or a public one (without), the response in the callback's query.
 *
 * What comes back is checked as the specifications require: the response's
 * `iss` where the provider declares it (RFC 9207), and the ID token's
 * issuer, audience, expiry, nonce, and signature against the keys the
 * issuer publishes. The signature is checked although the token comes
 * straight from the token endpoint over TLS, where the specification lets
 * a client skip it (`enableNonRepudiationChecks`); the library verifies
 * against published key pairs only, so a token unsigned or signed with
 * the client's secret is refused even from an issuer whose discovery says
 * it signs so. The ID token's `sub` is the subject; user information,
 * where the provider has an endpoint for it, adds the claims the ID token
 * lacks, and must be about the same subject.
 */

/** This kind's `type`. */
const OIDC_TYPE = "oidc";

/** The scopes a new provider asks for. */
const DEFAULT_SCOPES = "openid email profile";

const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          kind: "text",
          key: "issuer",
          label: "Issuer",
          placeholder: "https://login.example.com",
          required: true,
        },
        { kind: "text", key: "clientId", label: "Client ID", required: true },
        { kind: "secret", key: "clientSecret", label: "Client secret" },
        {
          kind: "text",
          key: "scopes",
          label: "Scopes",
          default: DEFAULT_SCOPES,
          advanced: true,
        },
      ],
    },
  ],
};

/** What a provider of this kind is configured with, once normalized. */
interface OidcSettings {
  issuer: string;
  clientId: string;
  scopes: string;
}

export interface OidcOptions {
  /** The longest one request to the provider may take, in milliseconds. */
  timeoutMs?: number;
  /** The most bytes one answer of the provider may hold. */
  maxBytes?: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
  /** How long what an issuer publishes about itself is kept, in milliseconds. */
  discoveryTtlMs?: number;
}

const invalid = (field: string, message: string) =>
  new NoviError("invalid-request", message, { details: { field } });

const DISCOVERY_PATH = "/.well-known/openid-configuration";

/**
 * The issuer as it is kept: an `https` address (or `http` at a loopback
 * address, where the operator allows it) without a query or fragment. A
 * pasted address of the discovery document is taken back to its issuer.
 */
function readIssuer(services: Pick<Services, "config">, value: Json | undefined): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid("issuer", "Enter the issuer's address, such as https://login.example.com.");
  }
  let text = value.trim();
  if (text.endsWith(DISCOVERY_PATH)) text = text.slice(0, -DISCOVERY_PATH.length);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid("issuer", "Enter the issuer's address, such as https://login.example.com.");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw invalid("issuer", "An issuer's address has no user name, password, query, or fragment.");
  }
  if (!mayReach(services, url)) {
    throw invalid(
      "issuer",
      url.protocol === "http:" && namesLoopback(url.hostname)
        ? "An issuer is reached over https. For one on this machine, the operator can set NOVI_SIGN_IN_LOOPBACK_HTTP=true."
        : "An issuer's address starts with https://.",
    );
  }
  return text;
}

function readSettings(services: Pick<Services, "config">, value: FormValue): OidcSettings {
  const issuer = readIssuer(services, value.issuer);
  const clientIdValue = value.clientId;
  const clientId = typeof clientIdValue === "string" ? clientIdValue.trim() : "";
  if (clientId === "") throw invalid("clientId", "Enter the client ID the provider gave Novi.");
  if (clientId.length > 512 || hasControlCharacters(clientId)) {
    throw invalid("clientId", "This is not a client ID the provider could have given.");
  }
  const scopesValue = value.scopes;
  const given =
    typeof scopesValue === "string" && scopesValue.trim() !== "" ? scopesValue : DEFAULT_SCOPES;
  const scopes = [...new Set(given.trim().split(/\s+/))];
  // RFC 6749's scope-token: printable ASCII other than space, `"`, and `\`.
  if (scopes.some((scope) => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope)) || scopes.length > 50) {
    throw invalid(
      "scopes",
      "Separate scopes with spaces; each is letters, digits, and punctuation.",
    );
  }
  if (!scopes.includes("openid")) {
    throw invalid("scopes", "The scopes must include openid.");
  }
  return { issuer, clientId, scopes: scopes.join(" ") };
}

/** How the client proves itself at the token endpoint, as the provider says it accepts. */
function clientAuthentication(
  library: typeof client,
  metadata: client.ServerMetadata,
  secret: string | undefined,
): client.ClientAuth {
  if (secret === undefined || secret === "") return library.None();
  const methods = metadata.token_endpoint_auth_methods_supported;
  // The specifications' default is client_secret_basic.
  if (methods === undefined || methods.includes("client_secret_basic")) {
    return library.ClientSecretBasic(secret);
  }
  return library.ClientSecretPost(secret);
}

interface Discovered {
  revision: number;
  issuer: string;
  at: number;
  config: client.Configuration;
}

/** An OpenID Connect provider, with its limits. */
export function createOidcProvider(options: OidcOptions = {}): RedirectProvider {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const discoveryTtlMs = options.discoveryTtlMs ?? 5 * 60_000;
  /**
   * What each provider's issuer published, at its revision, for the app
   * that asked: it holds that app's client and its way out, and apps of one
   * process share this kind of provider while their databases may hold a
   * provider of the same ID.
   */
  const discovered = new WeakMap<Services, Map<string, Discovered>>();

  const outbound = (services: Services): Outbound =>
    outboundFor(services, {
      timeoutMs,
      maxBytes,
      ...(options.lookup ? { lookup: options.lookup } : {}),
    });

  /** Discovery for one issuer and client, with the checks Novi always makes. */
  async function discover(
    library: typeof client,
    services: Services,
    settings: OidcSettings,
    secret: string | undefined,
  ): Promise<client.Configuration> {
    const fetcher = outbound(services).fetch;
    const insecure = new URL(settings.issuer).protocol === "http:";
    const execute = [library.enableNonRepudiationChecks];
    // Reached at all only where the outbound fetch allowed http: a loopback address the operator allows.
    if (insecure) execute.push(library.allowInsecureRequests);
    // Discovered without the client's authentication first, to choose it from what the issuer accepts.
    const probe = await library.discovery(
      new URL(settings.issuer),
      settings.clientId,
      undefined,
      undefined,
      {
        [library.customFetch]: libraryFetch(fetcher),
        timeout: Math.ceil(timeoutMs / 1000),
        execute,
      },
    );
    const metadata = probe.serverMetadata();
    const config = new library.Configuration(
      metadata,
      settings.clientId,
      secret === undefined || secret === "" ? undefined : { client_secret: secret },
      clientAuthentication(library, metadata, secret),
    );
    // User information's numbers kept as the provider wrote them, as the ID token's are.
    config[library.customFetch] = libraryFetch(exactJsonFrom(metadata.userinfo_endpoint, fetcher));
    config.timeout = Math.ceil(timeoutMs / 1000);
    for (const extension of execute) extension(config);
    return config;
  }

  async function configurationOf(
    library: typeof client,
    services: Services,
    provider: ProviderConfig,
  ): Promise<client.Configuration> {
    const settings = readSettings(services, provider.settings);
    const known = discovered.get(services) ?? new Map<string, Discovered>();
    discovered.set(services, known);
    const cached = known.get(provider.id);
    const now = Date.now();
    if (
      cached &&
      cached.revision === provider.revision &&
      cached.issuer === settings.issuer &&
      now - cached.at < discoveryTtlMs
    ) {
      return cached.config;
    }
    const config = await discover(library, services, settings, provider.secrets.clientSecret);
    known.set(provider.id, {
      revision: provider.revision,
      issuer: settings.issuer,
      at: now,
      config,
    });
    return config;
  }

  return {
    shape: "redirect",
    type: OIDC_TYPE,
    displayName: "OpenID Connect",
    form: FORM,
    // A subject is unique at its issuer, and a pairwise one (Entra ID's) at its client too.
    identifies: ["issuer", "clientId"],
    // The client secret goes to the token endpoint the issuer publishes.
    resetOn: ["issuer"],
    // `email_verified`, which some providers leave out.
    verifiesAddresses: true,
    registration: ({ callback }) => [{ label: "Callback address", value: callback }],
    answers: { by: "query" },
    problems: OIDC_PROBLEMS,

    async normalize(services, value) {
      const settings = readSettings(services, value);
      return {
        settings: {
          issuer: settings.issuer,
          clientId: settings.clientId,
          scopes: settings.scopes,
        },
      };
    },

    async check(services, value) {
      let settings: OidcSettings;
      try {
        settings = readSettings(services, value);
      } catch (error) {
        if (error instanceof NoviError) return { ok: false, problem: error.message };
        throw error;
      }
      const host = new URL(settings.issuer).host;
      const library = await import("openid-client");
      let config: client.Configuration;
      try {
        config = await discover(library, services, settings, undefined);
      } catch (error) {
        return { ok: false, problem: discoveryProblem(error, settings.issuer, host) };
      }
      return checkPublished(services, config, outbound(services));
    },

    async begin(services, provider, attempt) {
      const library = await import("openid-client");
      let config: client.Configuration;
      try {
        config = await configurationOf(library, services, provider);
      } catch (error) {
        throw outboundCause(error)
          ? new SignInError("unreachable")
          : new SignInError("invalid-response", "malformed");
      }
      const settings = readSettings(services, provider.settings);
      const url = library.buildAuthorizationUrl(config, {
        redirect_uri: provider.addresses.callback,
        scope: settings.scopes,
        code_challenge: await library.calculatePKCECodeChallenge(attempt.verifier),
        code_challenge_method: "S256",
        state: attempt.state,
        nonce: attempt.nonce,
      });
      return { redirectUrl: url.href };
    },

    async complete(services, provider, answer, attempt) {
      // Every answer here carries a code the provider gives for a request of Novi's.
      if (attempt === null) throw new SignInError("expired");
      const library = await import("openid-client");
      const { classifyCompletion } = await import("./classify.ts");
      try {
        const config = await configurationOf(library, services, provider);
        const tokens = await library.authorizationCodeGrant(config, answer.url, {
          pkceCodeVerifier: attempt.verifier,
          expectedState: attempt.state,
          expectedNonce: attempt.nonce,
          idTokenExpected: true,
        });
        const idToken = tokens.claims();
        if (!idToken || typeof tokens.id_token !== "string") {
          throw new SignInError("invalid-response", "no-id-token");
        }
        // The token's own bytes, verified above, read again with their numbers exact.
        const claims: Record<string, Json> = exactPayload(tokens.id_token) ?? {
          ...(idToken as Record<string, Json>),
        };
        const metadata = config.serverMetadata();
        if (metadata.userinfo_endpoint && typeof tokens.access_token === "string") {
          const info = await library.fetchUserInfo(config, tokens.access_token, idToken.sub);
          for (const [name, value] of Object.entries(info)) {
            if (!(name in claims) && value !== undefined) claims[name] = value as Json;
          }
        }
        return identityOf(claims);
      } catch (error) {
        throw classifyCompletion(error);
      }
    },
  };
}

/**
 * What `email_verified` says: `true` (or the text "true", as some providers
 * write it), `false` (or "false"), or nothing. Anything else ("TRUE", 1, a
 * list) is not a yes: it counts as `false`, so a provider's rules cannot
 * vouch over it either.
 */
function verifiedClaim(value: Json | undefined): boolean | null {
  if (value === undefined || value === null) return null;
  return value === true || value === "true";
}

/** Who the claims say signed in. */
function identityOf(claims: Record<string, Json>): ExternalIdentity {
  const subject = claims.sub;
  if (typeof subject !== "string" || subject === "" || subject.length > 255) {
    throw new SignInError("invalid-response", "malformed");
  }
  // Held to the schema an invitation's address is, and normalized as it is.
  const parsed = emailSchema.safeParse(claims.email);
  const email = parsed.success ? parsed.data : null;
  return {
    subject,
    email,
    emailVerified: email === null ? null : verifiedClaim(claims.email_verified),
    name: nameOf(claims),
    claims,
  };
}

function nameOf(claims: Record<string, Json>): string | null {
  const text = (value: Json | undefined) =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  const given = text(claims.given_name);
  const family = text(claims.family_name);
  return (
    text(claims.name) ??
    (given || family ? [given, family].filter(Boolean).join(" ") : null) ??
    text(claims.preferred_username)
  );
}

/** What is wrong when an issuer's discovery failed, in words for an administrator. */
function discoveryProblem(error: unknown, issuer: string, host: string): string {
  const outbound = outboundCause(error);
  if (outbound) return outbound.message;
  const codes = new Set<string>();
  for (let current = error, depth = 0; depth < 8; depth++) {
    if (typeof current !== "object" || current === null) break;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") codes.add(code);
    current = (current as { cause?: unknown }).cause;
  }
  if (codes.has("OAUTH_TIMEOUT") || codes.has("OAUTH_ABORT")) {
    return `${host} did not answer in time.`;
  }
  if (codes.has("OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED")) {
    return `What ${host} publishes names another address as its issuer. Enter the issuer exactly as the provider gives it; check for a missing or extra / at the end.`;
  }
  return `${issuer} is not an OpenID Connect issuer: Novi found no issuer's settings at ${issuer}${DISCOVERY_PATH}. Check the address.`;
}

/** Whether what discovery found is enough to sign people in with, in words. */
async function checkPublished(
  services: Services,
  config: client.Configuration,
  outbound: Outbound,
): Promise<ProviderCheck> {
  const metadata = config.serverMetadata();
  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    return {
      ok: false,
      problem:
        "The issuer does not publish where to sign in and where to exchange codes, so it cannot sign people in.",
    };
  }
  const methods = metadata.code_challenge_methods_supported;
  if (methods !== undefined && !methods.includes("S256")) {
    return {
      ok: false,
      problem:
        "The issuer does not offer PKCE with S256, which Novi needs to sign people in safely.",
    };
  }
  const types = metadata.response_types_supported;
  if (Array.isArray(types) && !types.includes("code")) {
    return { ok: false, problem: "The issuer does not offer the authorization code flow." };
  }
  if (!metadata.jwks_uri) {
    return {
      ok: false,
      problem: "The issuer publishes no keys, so Novi cannot check who it signs in.",
    };
  }
  // Every endpoint is held to the same rules: reaching them is part of every sign-in.
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.userinfo_endpoint,
  ]) {
    if (endpoint === undefined) continue;
    const url = new URL(endpoint);
    if (!mayReach(services, url)) {
      return {
        ok: false,
        problem: `The issuer sends people to ${url.host} over plain http. Novi signs in over https only.`,
      };
    }
  }
  let keys: unknown;
  try {
    const response = await outbound.fetch(metadata.jwks_uri, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    keys = response.ok ? await response.json() : null;
  } catch (error) {
    const outbound = outboundCause(error);
    if (outbound) return { ok: false, problem: outbound.message };
    keys = null;
  }
  const list =
    typeof keys === "object" && keys !== null ? (keys as { keys?: unknown }).keys : undefined;
  const signing = Array.isArray(list)
    ? list.filter(
        (key) =>
          typeof key === "object" &&
          key !== null &&
          ["RSA", "EC", "OKP"].includes(String((key as { kty?: unknown }).kty)) &&
          (key as { use?: unknown }).use !== "enc",
      )
    : [];
  if (signing.length === 0) {
    return { ok: false, problem: "The issuer publishes no keys to check sign-ins with." };
  }
  // The token and user information endpoints are reached at every sign-in: their hosts must be ones Novi may reach.
  for (const endpoint of [metadata.token_endpoint, metadata.userinfo_endpoint]) {
    if (endpoint === undefined) continue;
    try {
      await outbound.reach(endpoint);
    } catch (error) {
      const refused = outboundCause(error);
      if (refused) return { ok: false, problem: refused.message };
      throw error;
    }
  }
  return { ok: true };
}
