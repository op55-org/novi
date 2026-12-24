import {
  AGENT_SCOPES,
  type AgentScope,
  type AgentSettings,
  isThisComputer,
  MAX_CONNECT_QUERY,
  NoviError,
  sameRedirectAddress,
  withNeededScopes,
} from "@novi/core";
import { scopesToOffer } from "../../access/agent-scopes.ts";
import type { UserSubject } from "../../identity/subject.ts";
import type { RequestInfo, Services } from "../../services.ts";
import { authorizationIssuer, mcpAddresses } from "../addresses.ts";
import { type App, findApp } from "./apps.ts";

/**
 * Reading what an app asks for (OAuth 2.1, 4.1.1), from the query a
 * person's browser came with. Two things are found first, and nothing is
 * sent anywhere before both are: the app, and that the address named is
 * its own. Until then whatever is wrong is told to the person, on Novi's
 * page, as an error of Novi's; after, it is the app's to know, at its
 * address, when the person follows it there.
 *
 * Nothing is sent back by itself, even then: anyone can register an app
 * with an address of theirs and a request that fails, and a link to this
 * site would lead there (OAuth 2.1, 7.12.2). The person is shown where,
 * and presses the button.
 */

/** What is asked, found sound. */
export interface AskedToConnect {
  app: App;
  /** The app's address the answer goes to, exactly as it was asked. */
  redirectUri: string;
  /** The app's own value, sent back with the answer as it came; null when it sent none. */
  state: string | null;
  challenge: string;
  resource: string;
  /** What the person may choose from: asked for, and possible here and for them. */
  scopes: AgentScope[];
}

/** What is wrong with a request whose app and address are known: for the person, and for the app. */
export interface RefusedToConnect {
  app: App;
  redirectUri: string;
  /** For the person. */
  message: string;
  /** The app's address, with the protocol's error. */
  location: string;
}

/** The parameters Novi reads; a request that repeats one is refused, and any other is ignored. */
const PARAMETERS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "response_mode",
  "code_challenge",
  "code_challenge_method",
  "resource",
  "scope",
  "state",
] as const;
type Parameter = (typeof PARAMETERS)[number];

/** A SHA-256 in base64url: what an S256 challenge is. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** A query as the page's address carries it (`connectRequestSchema`). */
export function encodedQuery(query: string): string {
  return `r.${Buffer.from(query, "utf8").toString("base64url")}`;
}

/** The query an encoded request holds; refused when it is none. */
export function decodedQuery(request: string): string {
  const query = Buffer.from(request.slice(2), "base64url").toString("utf8");
  if (query === "" || query.length > MAX_CONNECT_QUERY) throw incomplete();
  return query;
}

const incomplete = () =>
  new NoviError(
    "invalid-request",
    "This link is not complete, so Novi cannot tell which app it is from. Start again from the app.",
  );

/** Whether an address an app asks a token for is this installation's endpoint, however its host's case is written. */
export function isThisEndpoint(asked: string, own: string): boolean {
  try {
    return new URL(asked).href === own && !asked.includes("#");
  } catch {
    return false;
  }
}

/**
 * The scopes asked for, with those each needs: every one when none is
 * named, and null when none named is one of Novi's. What Novi does not
 * know is left out, as the answer then says (OAuth 2.1, 3.2.3.1).
 */
export function askedScopes(scope: string | undefined): AgentScope[] | null {
  const named = (scope ?? "").split(" ").filter((each) => each !== "");
  if (named.length === 0) return [...AGENT_SCOPES];
  const known = AGENT_SCOPES.filter((each) => named.includes(each));
  return known.length === 0 ? null : withNeededScopes(known);
}

/** An app's address with an answer's parameters after what it holds already, which stays as it is. */
export function withAnswer(address: string, answer: Record<string, string | null>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(answer)) if (value !== null) query.set(name, value);
  const join = !address.includes("?") ? "?" : /[?&]$/.test(address) ? "" : "&";
  return `${address}${join}${query}`;
}

/** Where an answer goes, as the page shows it before it is sent. */
export function sendTo(address: string): { host: string; address: string; thisComputer: boolean } {
  return { host: new URL(address).host, address, thisComputer: isThisComputer(address) };
}

/**
 * What a query asks for, read for the person who opened it. Throws what is
 * told to them alone; answers `RefusedToConnect` once the app may be told.
 */
export async function readRequest(
  services: Services,
  settings: AgentSettings,
  subject: UserSubject,
  query: string,
  request: RequestInfo,
): Promise<{ asked: AskedToConnect } | { refused: RefusedToConnect }> {
  const search = new URLSearchParams(query);
  const given = new Map<Parameter, string>();
  const repeated = new Set<Parameter>();
  for (const name of PARAMETERS) {
    // One sent empty is as one not sent (OAuth 2.1, 3.1).
    const values = search.getAll(name).filter((value) => value !== "");
    if (values.length > 1) repeated.add(name);
    if (values[0] !== undefined) given.set(name, values[0]);
  }

  const clientId = given.get("client_id");
  if (clientId === undefined || repeated.has("client_id") || repeated.has("redirect_uri")) {
    throw incomplete();
  }
  const app = await findApp(services, settings.apps, clientId, request);
  if (app === null) {
    throw new NoviError(
      "not-found",
      "Novi does not know the app that sent you here. Remove Novi from the app and add it again, or ask an administrator to register the app.",
    );
  }
  const [only, ...others] = app.redirectUris;
  const redirectUri = given.get("redirect_uri") ?? (others.length === 0 ? only : undefined);
  if (
    redirectUri === undefined ||
    !app.redirectUris.some((known) => sameRedirectAddress(known, redirectUri))
  ) {
    throw new NoviError(
      "invalid-request",
      "The app asked for the answer at an address that is not one of its own, so nothing was sent. If you did not start this yourself, close this page.",
    );
  }

  const state = repeated.has("state") ? null : (given.get("state") ?? null);
  const refuse = (error: string, description: string, message: string) => ({
    refused: {
      app,
      redirectUri,
      message,
      location: withAnswer(redirectUri, {
        error,
        error_description: description,
        state,
        iss: authorizationIssuer(services.config.site),
      }),
    },
  });
  const outdated = "The app asked in a way Novi does not take. Its maker has to change it.";
  if (repeated.size > 0) {
    return refuse("invalid_request", `${[...repeated][0]} is given more than once.`, outdated);
  }
  if (given.get("response_type") !== "code") {
    return given.has("response_type")
      ? refuse("unsupported_response_type", "The one response_type is code.", outdated)
      : refuse("invalid_request", "response_type is missing.", outdated);
  }
  if ((given.get("response_mode") ?? "query") !== "query") {
    return refuse("invalid_request", "The one response_mode is query.", outdated);
  }
  const challenge = given.get("code_challenge");
  if (
    challenge === undefined ||
    given.get("code_challenge_method") !== "S256" ||
    !CHALLENGE.test(challenge)
  ) {
    return refuse(
      "invalid_request",
      "Send a code_challenge with code_challenge_method=S256 (RFC 7636).",
      outdated,
    );
  }
  const { resource } = mcpAddresses(services.config.site.origin);
  const forWhat = given.get("resource");
  if (forWhat === undefined || !isThisEndpoint(forWhat, resource)) {
    return refuse(
      "invalid_target",
      `The one resource is ${resource}.`,
      forWhat === undefined
        ? outdated
        : "The app asked for a way into another server than this one.",
    );
  }
  const scopes = askedScopes(given.get("scope"));
  if (scopes === null) {
    return refuse(
      "invalid_scope",
      `The scopes are ${AGENT_SCOPES.join(", ")}.`,
      "The app asked for nothing Novi can give.",
    );
  }
  const possible = await scopesToOffer(services, subject, settings.results);
  return {
    asked: {
      app,
      redirectUri,
      state,
      challenge,
      resource,
      scopes: scopes.filter((scope) => possible.includes(scope)),
    },
  };
}
