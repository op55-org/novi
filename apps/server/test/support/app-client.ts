import { createHash } from "node:crypto";
import {
  type AgentSettings,
  CONNECT_PATH,
  type ConnectQuestion,
  connectRoutes,
  type RouteInput,
} from "@novi/core";
import type { NoviApp } from "../../src/app.ts";
import { type AppSecrets, newAppSecrets } from "../../src/identity/app-tokens.ts";
import { newToken } from "../../src/platform/tokens.ts";
import { appFetch, initializeMessage } from "./agents.ts";
import {
  createTestServer,
  type TestClient,
  type TestServer,
  type TestServerOptions,
} from "./server.ts";

/**
 * An app that connects by signing in, a step at a time: what it sends to
 * the protocol's paths, and what its person does on the page between, each
 * of which a test may bend. The whole flow with the maintained client SDK
 * is in `agents-connect-sdk.test.ts`; this is for what no good client does.
 */

/** The site apps connect to: signing in needs `https`. */
export const SITE = "https://novi.test";
export const RESOURCE = `${SITE}/mcp`;

/** Where the test's app is sent back to. */
export const CALLBACK = "https://app.example/callback";

/** A server apps can connect to. */
export const createConnectServer = (options: TestServerOptions = {}) =>
  createTestServer({ ...options, env: { NOVI_SITE_URL: SITE, ...options.env } });

type App = Pick<NoviApp, "app">;

/** A `GET` of one of the site's paths, as a browser or an app sends it. */
export const get = (novi: App, path: string, headers: Record<string, string> = {}, ip?: string) =>
  appFetch(novi, ip)(new URL(path, SITE), { headers });

/** A form sent to one of the protocol's paths, by an app's server. */
export function post(
  novi: App,
  path: string,
  form: Record<string, string | undefined> | string,
  options: { headers?: Record<string, string>; ip?: string } = {},
): Promise<Response> {
  const given = typeof form === "string" ? form : new URLSearchParams(defined(form)).toString();
  return appFetch(novi, options.ip)(new URL(path, SITE), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...options.headers },
    body: given,
  });
}

const defined = (values: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])));

/** Registers an app as it registers itself; returns its identifier. */
export async function registerApp(
  novi: App,
  claim: Record<string, unknown> = {},
  ip?: string,
): Promise<string> {
  const response = await register(novi, claim, ip);
  if (response.status !== 201) throw new Error(`Registering answered ${await response.text()}`);
  const { client_id } = (await response.json()) as { client_id: string };
  return client_id;
}

/** What registering answers, whatever it is. */
export function register(
  novi: App,
  claim: Record<string, unknown> | string = {},
  ip?: string,
): Promise<Response> {
  return appFetch(novi, ip)(new URL("/oauth/register", SITE), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body:
      typeof claim === "string"
        ? claim
        : JSON.stringify({
            client_name: "Test app",
            redirect_uris: [CALLBACK],
            grant_types: ["authorization_code", "refresh_token"],
            ...claim,
          }),
  });
}

export const challengeFor = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

/** An app's request, sound unless `change` bends it; undefined leaves a parameter out. */
export function requestOf(
  clientId: string,
  change: Record<string, string | undefined> = {},
): { query: string; verifier: string; state: string } {
  const verifier = newToken();
  const state = newToken();
  const query = new URLSearchParams(
    defined({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: challengeFor(verifier),
      code_challenge_method: "S256",
      resource: RESOURCE,
      state,
      ...change,
    }),
  ).toString();
  return { query, verifier, state };
}

/** Where the authorization endpoint sends a browser with `query`: what the page's address carries. */
export async function pageRequest(novi: App, query: string): Promise<string> {
  const response = await get(novi, `/oauth/authorize?${query}`);
  if (response.status !== 303) throw new Error(`Authorizing answered ${response.status}`);
  const to = new URL(response.headers.get("location") ?? "", SITE);
  if (to.origin !== SITE || to.pathname !== CONNECT_PATH) throw new Error(`Sent to ${to.href}`);
  return to.searchParams.get("request") ?? "";
}

/** The question the page puts to `person`; fails for a request that cannot be answered. */
export async function askedOf(
  novi: App,
  person: TestClient,
  query: string,
): Promise<Extract<ConnectQuestion, { state: "ask" }>> {
  const question = await person.ok(connectRoutes.read, {
    body: { request: await pageRequest(novi, query) },
  });
  if (question.state !== "ask") throw new Error(`Refused: ${question.message}`);
  return question;
}

type Allow = Partial<NonNullable<RouteInput<typeof connectRoutes.answer>["body"]["allow"]>>;

/** Allows a question as `person` does on the page; returns the address they are sent to. */
export async function allow(person: TestClient, ticket: string, choices: Allow = {}) {
  const { location } = await person.ok(connectRoutes.answer, {
    body: { ticket, allow: allowing(person, choices) },
  });
  return new URL(location);
}

/** What the page sends when `person` allows `choices`. */
export const allowing = (person: TestClient, choices: Allow = {}) => ({
  scopes: [],
  ...(person.password === null ? {} : { password: person.password }),
  ...choices,
});

/** One app's code, and what trades it. */
export interface Coded {
  clientId: string;
  code: string;
  verifier: string;
}

/** From the app's request to its code, `person` allowing `choices`. */
export async function codeFor(
  novi: App,
  person: TestClient,
  clientId: string,
  choices: Allow = {},
  change: Record<string, string | undefined> = {},
): Promise<Coded> {
  const { query, verifier } = requestOf(clientId, change);
  const { ticket } = await askedOf(novi, person, query);
  const code = (await allow(person, ticket, choices)).searchParams.get("code");
  if (code === null) throw new Error("No code came back.");
  return { clientId, code, verifier };
}

/** Trades a code as its app does, unless `change` bends it. */
export function trade(
  novi: App,
  coded: Coded,
  change: Record<string, string | undefined> = {},
  options: { headers?: Record<string, string>; ip?: string } = {},
): Promise<Response> {
  return post(
    novi,
    "/oauth/token",
    {
      grant_type: "authorization_code",
      client_id: coded.clientId,
      code: coded.code,
      code_verifier: coded.verifier,
      redirect_uri: CALLBACK,
      resource: RESOURCE,
      ...change,
    },
    options,
  );
}

/** What an app holds once connected. */
export interface Connected {
  clientId: string;
  access: string;
  refresh: string;
  scope: string;
  expiresIn: number;
}

/** What the token endpoint answered, as an app reads it. */
export async function connectedBy(clientId: string, response: Response): Promise<Connected> {
  if (response.status !== 200) {
    throw new Error(`The token endpoint answered ${response.status}: ${await response.text()}`);
  }
  const body = (await response.json()) as Record<string, unknown>;
  return {
    clientId,
    access: String(body.access_token),
    refresh: body.refresh_token === undefined ? "" : String(body.refresh_token),
    scope: String(body.scope),
    expiresIn: Number(body.expires_in),
  };
}

/** Connects an app for `person`, start to end. */
export async function connectApp(
  novi: App,
  person: TestClient,
  options: { clientId?: string; choices?: Allow } = {},
): Promise<Connected> {
  const clientId = options.clientId ?? (await registerApp(novi));
  const coded = await codeFor(novi, person, clientId, options.choices);
  return connectedBy(clientId, await trade(novi, coded));
}

/** Trades a refresh token as its app does, unless `change` bends it. */
export function refresh(
  novi: App,
  held: Pick<Connected, "clientId" | "refresh">,
  change: Record<string, string | undefined> = {},
  options: { headers?: Record<string, string>; ip?: string } = {},
): Promise<Response> {
  return post(
    novi,
    "/oauth/token",
    {
      grant_type: "refresh_token",
      client_id: held.clientId,
      refresh_token: held.refresh,
      resource: RESOURCE,
      ...change,
    },
    options,
  );
}

/** What the endpoint answers a client's first message with `token`: 200 while it is live. */
export async function endpointAnswers(novi: App, token: string, ip?: string): Promise<number> {
  const response = await appFetch(novi, ip)(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(initializeMessage()),
  });
  await response.text();
  return response.status;
}

/** The protocol's error an answer holds, with its status: `400 invalid_grant`. */
export async function refusal(response: Response): Promise<string> {
  const body = (await response.json()) as { error?: unknown };
  return `${response.status} ${String(body.error)}`;
}

/** Text with the form of a refresh token that is nobody's. */
export function madeUpRefreshToken(): string {
  const made: AppSecrets = newAppSecrets(true, new Date()).secrets;
  if (made.refresh === null) throw new Error("No refresh token was made.");
  return made.refresh;
}

/** The ways apps become known, each on or off. */
export const ways = (documents: boolean, registration: boolean): Pick<AgentSettings, "apps"> => ({
  apps: { documents, registration },
});

/** A tool called with `token`, as a client that began in 2025 calls it. */
export function callOf(
  novi: TestServer,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  return Promise.resolve(
    novi.app.request(RESOURCE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
}
