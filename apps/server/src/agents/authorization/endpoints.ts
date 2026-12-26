import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import {
  AGENT_SCOPES,
  type AgentSettings,
  CONNECT_PATH,
  isNoviError,
  MAX_CONNECT_QUERY,
} from "@novi/core";
import type { Context, Hono } from "hono";
import {
  BODY_CUT_SHORT,
  BodyNotText,
  BodyTooLarge,
  bodyText,
  checkBodyLength,
  requestSize,
} from "../../http/body.ts";
import type { AppEnv } from "../../http/router.ts";
import { addressKey, takeAttempt } from "../../identity/rate-limit.ts";
import type { Services } from "../../services.ts";
import {
  AUTHORIZATION_PATHS,
  authorizationIssuer,
  mcpAddresses,
  signingInPossible,
} from "../addresses.ts";
import { readAgentSettings } from "../settings.ts";
import {
  findKnownApp,
  type KnownApp,
  provesItself,
  REGISTRATIONS_PER_ADDRESS,
  registerItself,
} from "./apps.ts";
import { countRefusal } from "./limits.ts";
import { readClaim } from "./metadata.ts";
import { encodedQuery } from "./requests.ts";
import { type Form, notValid, revoke, trade } from "./token.ts";

/**
 * Novi as the authorization server of its own endpoint: what an app calls,
 * as the protocol writes it (OAuth 2.1; RFC 8414, 7591, 7009).
 *
 * | Path | What it does |
 * | --- | --- |
 * | `GET /.well-known/oauth-authorization-server` | Says what is built, and nothing else. |
 * | `GET /oauth/authorize` | Sends a person's browser to the page that asks them (`CONNECT_PATH`), with the request as it came. |
 * | `POST /oauth/token` | Trades a code, or a refresh token. |
 * | `POST /oauth/register` | Registers an app that asks to be. |
 * | `POST /oauth/revoke` | Ends a connection. |
 *
 * None of these reads a cookie: who a person is, is asked by the page's own
 * routes. While agents are off, or signing in is not possible at this
 * address, each answers as a path that does not exist, as does the page. A
 * page of another site is refused, as the endpoint refuses it. Whatever is
 * refused is counted against the address it came from (`limits.ts`) and
 * nothing of what was sent is logged.
 */

/** The largest form an app may send: a code, a verifier, and two addresses fit many times over. */
export const FORM_LIMIT_BYTES = 16 * 1024;

/** An answer that holds, or refuses, a secret: kept by nobody on the way. */
const NOT_KEPT = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

/** What an endpoint is given: the settings it was judged by, and its request. */
interface Call {
  c: Context<AppEnv>;
  settings: AgentSettings;
}

/** Mounts the authorization server's paths, before the web app, whose pages answer every other. */
export function mountAuthorization(app: Hono<AppEnv>, services: Services): void {
  const site = services.config.site;
  const possible = signingInPossible(site);

  /** The settings while signing in is on; null while every path here is one that does not exist. */
  const settingsOn = async (): Promise<AgentSettings | null> => {
    if (!possible) return null;
    const settings = await readAgentSettings(services.db);
    return settings.enabled ? settings : null;
  };
  const notFound = (c: Context<AppEnv>) => c.text("Not found", 404);

  app.get(AUTHORIZATION_PATHS.metadata, async (c) => {
    const settings = await settingsOn();
    if (settings === null) return notFound(c);
    const at = (path: string) => new URL(path, site.origin).toString();
    const ways = ["none", "client_secret_basic", "client_secret_post"];
    return c.json({
      issuer: authorizationIssuer(site),
      authorization_endpoint: at(AUTHORIZATION_PATHS.authorize),
      token_endpoint: at(AUTHORIZATION_PATHS.token),
      revocation_endpoint: at(AUTHORIZATION_PATHS.revoke),
      ...(settings.apps.registration
        ? { registration_endpoint: at(AUTHORIZATION_PATHS.register) }
        : {}),
      ...(settings.apps.documents ? { client_id_metadata_document_supported: true } : {}),
      scopes_supported: [...AGENT_SCOPES],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ways,
      revocation_endpoint_auth_methods_supported: ways,
      authorization_response_iss_parameter_supported: true,
    });
  });

  // The page asks for the session, and signs in whoever has none; nothing is read or decided here,
  // so a link to this path tells its sender nothing.
  app.get(AUTHORIZATION_PATHS.authorize, async (c) => {
    if ((await settingsOn()) === null) return notFound(c);
    const query = new URL(c.req.url).search.slice(1);
    c.header("Cache-Control", "no-store");
    return c.redirect(
      query === "" || query.length > MAX_CONNECT_QUERY
        ? CONNECT_PATH
        : `${CONNECT_PATH}?request=${encodedQuery(query)}`,
      303,
    );
  });
  // The page itself is the web app's: gone with the rest while signing in is off.
  app.get(CONNECT_PATH, async (c, next) => {
    if ((await settingsOn()) === null) return notFound(c);
    return next();
  });

  /** What a `POST` answers: what each checks before anything of its own, then `answer`'s, or its refusal. */
  const answered = async (
    { c, settings }: Call,
    answer: (call: Call) => Promise<Response>,
  ): Promise<Response> => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== site.origin) {
      return c.text("Requests from other sites' pages are not accepted here.", 403);
    }
    try {
      checkBodyLength(c.req.raw, FORM_LIMIT_BYTES);
      return await answer({ c, settings });
    } catch (error) {
      if (error instanceof OAuthError) {
        const status = error.code === OAuthErrorCode.InvalidClient ? 401 : 400;
        return c.json(error.toResponseObject(), status, {
          ...NOT_KEPT,
          // Asked for where the app used it (OAuth 2.1, 3.2.4).
          ...(status === 401 && usedBasic(c) ? { "WWW-Authenticate": 'Basic realm="Novi"' } : {}),
        });
      }
      if (error instanceof BodyTooLarge) {
        const words = `Send at most ${requestSize(FORM_LIMIT_BYTES)}.`;
        return c.json({ error: "invalid_request", error_description: words }, 413, NOT_KEPT);
      }
      if (error instanceof BodyNotText) {
        const refused = { error: "invalid_request", error_description: error.message };
        return c.json(refused, 400, NOT_KEPT);
      }
      throw error;
    }
  };

  /** Mounts a `POST` of the protocol. Its refusals are counted here, by their status, however they came about. */
  const post = (path: string, answer: (call: Call) => Promise<Response>) => {
    app.post(path, async (c) => {
      const settings = await settingsOn();
      if (settings === null) return notFound(c);
      const response = await answered({ c, settings }, answer);
      if (!isRefusal(response.status)) return response;
      return (await pastLimit(c, () => countRefusal(services, c.get("request")))) ?? response;
    });
  };

  post(AUTHORIZATION_PATHS.token, async ({ c, settings }) => {
    const form = await readForm(c, TRADED);
    const known = await proven(services, settings, c, form);
    const outcome = await trade(services, settings, known, form, {
      request: c.get("request"),
      resource: mcpAddresses(site.origin).resource,
    });
    if ("retryAfterSeconds" in outcome) return tooManyRequests(c, outcome.retryAfterSeconds);
    return c.json(outcome, 200, NOT_KEPT);
  });

  post(AUTHORIZATION_PATHS.revoke, async ({ c, settings }) => {
    const form = await readForm(c, ENDED);
    const known = await proven(services, settings, c, form);
    await revoke(services, known, form, c.get("request"));
    return c.body(null, 200, NOT_KEPT);
  });

  post(AUTHORIZATION_PATHS.register, async ({ c, settings }) => {
    if (!settings.apps.registration) return notFound(c);
    if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
      throw new OAuthError(
        OAuthErrorCode.InvalidClientMetadata,
        "Send the registration as JSON, with Content-Type: application/json.",
      );
    }
    const claim = readClaim(jsonOf(await textOf(c)));
    if (claim === null) {
      throw new OAuthError(OAuthErrorCode.InvalidClientMetadata, "This is no app's registration.");
    }
    if (
      (claim.grant_types && !claim.grant_types.includes("authorization_code")) ||
      (claim.response_types && !claim.response_types.includes("code"))
    ) {
      throw new OAuthError(
        OAuthErrorCode.InvalidClientMetadata,
        "An app here uses the authorization_code grant and the code response type.",
      );
    }
    const address = addressKey(c.get("request").ipAddress);
    const tooMany = await pastLimit(c, () =>
      takeAttempt(services, REGISTRATIONS_PER_ADDRESS, address),
    );
    if (tooMany) return tooMany;
    const made = await registerItself(services, claim);
    if ("error" in made) {
      if (made.error === "temporarily_unavailable") {
        return c.json({ error: made.error, error_description: made.description }, 503, {
          ...NOT_KEPT,
          "Retry-After": "3600",
        });
      }
      throw new OAuthError(made.error, made.description);
    }
    services.logger.info("An app registered itself.", {
      requestId: c.get("request").requestId,
      app: made.app.clientId,
    });
    return c.json(
      {
        client_id: made.app.clientId,
        client_id_issued_at: Math.floor(made.createdAt.getTime() / 1000),
        client_name: made.app.name,
        redirect_uris: made.app.redirectUris,
        grant_types: made.app.refreshes
          ? ["authorization_code", "refresh_token"]
          : ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
      NOT_KEPT,
    );
  });

  // Nothing else is under this path: never the app's page.
  app.all("/oauth/*", notFound);
}

/**
 * Whether an answer refuses what was sent. A path that does not exist here
 * refuses nothing, and what a limit refused, that limit counted.
 */
const isRefusal = (status: number) =>
  status >= 400 && status < 500 && status !== 404 && status !== 429;

/** Runs `count`, which takes one of a limit; the answer past it, or null. */
async function pastLimit(
  c: Context<AppEnv>,
  count: () => Promise<unknown>,
): Promise<Response | null> {
  try {
    await count();
    return null;
  } catch (error) {
    if (!isNoviError(error) || error.code !== "rate-limited") throw error;
    const retry = error.details?.retryAfterSeconds;
    return tooManyRequests(c, typeof retry === "number" ? retry : 60);
  }
}

const tooManyRequests = (c: Context<AppEnv>, retryAfterSeconds: number) =>
  c.json(
    {
      error: OAuthErrorCode.TooManyRequests,
      error_description: "Too many requests. Wait, then try again.",
    },
    429,
    { ...NOT_KEPT, "Retry-After": String(retryAfterSeconds) },
  );

/** The body as text; one cut short is refused as the protocol refuses. */
async function textOf(c: Context<AppEnv>): Promise<string> {
  const text = await bodyText(c, FORM_LIMIT_BYTES);
  if (text === null) throw new OAuthError(OAuthErrorCode.InvalidRequest, BODY_CUT_SHORT);
  return text;
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What proves the app, in either form. */
const PROOF = ["client_id", "client_secret"];
/** What Novi reads of the form that trades. */
const TRADED = [
  ...PROOF,
  "grant_type",
  "code",
  "code_verifier",
  "redirect_uri",
  "refresh_token",
  "resource",
  "scope",
];
/** What Novi reads of the form that ends a connection. The kind of token it says it holds is not needed: both are looked for. */
const ENDED = [...PROOF, "token"];

/**
 * What the form an app sends holds of `names`: one given twice is refused,
 * and an empty one is as one not sent. Whatever else it holds is ignored,
 * however often it is given (OAuth 2.1, 3.2).
 */
async function readForm(c: Context<AppEnv>, names: readonly string[]): Promise<Form> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header("content-type") ?? "")) {
    throw new OAuthError(
      OAuthErrorCode.InvalidRequest,
      "Send a form, with Content-Type: application/x-www-form-urlencoded.",
    );
  }
  const form = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(await textOf(c))) {
    if (value === "" || !names.includes(name)) continue;
    if (form.has(name)) {
      throw new OAuthError(OAuthErrorCode.InvalidRequest, "A parameter is given more than once.");
    }
    form.set(name, value);
  }
  return form;
}

const usedBasic = (c: Context<AppEnv>) => /^Basic /i.test(c.req.header("authorization") ?? "");

/**
 * The app a request is from, proved as it must be: a public app by its
 * identifier alone (what it holds proves the rest), one with a secret by
 * that, sent in the header or in the form and never both. An app that is
 * not known and one that did not prove itself are refused alike; one that
 * says it is a document's nobody here allowed is refused for what it
 * brought instead, so that no answer tells whether anyone here uses it.
 */
async function proven(
  services: Services,
  settings: AgentSettings,
  c: Context<AppEnv>,
  form: Form,
): Promise<KnownApp> {
  const refused = () => new OAuthError(OAuthErrorCode.InvalidClient, "The app is not known here.");
  let clientId = form.get("client_id") ?? null;
  let secret = form.get("client_secret") ?? null;
  if (c.req.header("authorization") !== undefined) {
    const basic = basicOf(c.req.header("authorization") ?? "");
    if (basic === null) throw refused();
    if (secret !== null || (clientId !== null && clientId !== basic.id)) {
      throw new OAuthError(OAuthErrorCode.InvalidRequest, "Prove the app in one way, not two.");
    }
    clientId = basic.id;
    secret = basic.secret === "" ? null : basic.secret;
  }
  if (clientId === null) {
    throw new OAuthError(OAuthErrorCode.InvalidRequest, "client_id is missing.");
  }
  const app = await findKnownApp(services, settings.apps, clientId);
  if (app === null) {
    if (settings.apps.documents && clientId.startsWith("https://")) throw notValid();
    throw refused();
  }
  if (!provesItself(app, secret)) throw refused();
  return app;
}

/** The two parts of a `Basic` header, each written as in a form (RFC 6749, 2.3.1), or null. */
function basicOf(header: string): { id: string; secret: string } | null {
  const found = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header.trim());
  if (!found?.[1]) return null;
  const text = Buffer.from(found[1], "base64").toString("utf8");
  const colon = text.indexOf(":");
  if (colon < 0) return null;
  try {
    const decoded = (part: string) => decodeURIComponent(part.replaceAll("+", " "));
    return { id: decoded(text.slice(0, colon)), secret: decoded(text.slice(colon + 1)) };
  } catch {
    return null;
  }
}
