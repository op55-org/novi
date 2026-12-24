import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import type { AgentSettings } from "@novi/core";
import { transaction } from "../../db/transactions.ts";
import {
  isLive,
  mayActThroughToken,
  mayUse,
  storedScopes,
  type TokenRow,
} from "../../identity/access-tokens.ts";
import {
  type AppSecrets,
  endAppToken,
  endReused,
  findRefreshToken,
  rotateAppToken,
  secondsLeft,
} from "../../identity/app-tokens.ts";
import type { RequestInfo, Services } from "../../services.ts";
import { takeRequest } from "../requests.ts";
import type { KnownApp } from "./apps.ts";
import { tradeCode } from "./codes.ts";
import { isThisEndpoint } from "./requests.ts";

/**
 * What the token endpoint does once it knows which app asks: trades a code
 * for the app's first token, and a refresh token for its next. Every
 * refusal of either is the same words, whatever was wrong.
 */

/** A form's parameters, each given once and none empty (OAuth 2.1, 3.2). */
export type Form = ReadonlyMap<string, string>;

/** The one refusal of a code or a refresh token, whatever is wrong with it. */
export const notValid = () =>
  new OAuthError(OAuthErrorCode.InvalidGrant, "It is not valid: it may have run out or been used.");

/** A token as an app is sent it (OAuth 2.1, 3.2.3). */
export type TokenAnswer = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  /** What the person allowed, always said: it may be less than was asked. */
  scope: string;
  refresh_token?: string;
};

/** The person's or the token's requests a minute are used up. */
interface Wait {
  retryAfterSeconds: number;
}

/** A parameter the grant cannot do without. */
function needed(form: Form, name: string): string {
  const value = form.get(name);
  if (value === undefined) {
    throw new OAuthError(OAuthErrorCode.InvalidRequest, `${name} is missing.`);
  }
  return value;
}

export async function trade(
  services: Services,
  settings: AgentSettings,
  app: KnownApp,
  form: Form,
  at: { request: RequestInfo; resource: string },
): Promise<TokenAnswer | Wait> {
  // One that names no resource means the one it was allowed: there is no other here.
  const resource = form.get("resource");
  if (resource !== undefined && !isThisEndpoint(resource, at.resource)) {
    throw new OAuthError(OAuthErrorCode.InvalidTarget, `The one resource is ${at.resource}.`);
  }
  switch (needed(form, "grant_type")) {
    case "authorization_code": {
      const traded = await tradeCode(
        services,
        {
          app,
          code: needed(form, "code"),
          verifier: needed(form, "code_verifier"),
          redirectUri: form.get("redirect_uri") ?? null,
          resource: at.resource,
        },
        at.request,
      );
      if (traded === null) throw notValid();
      return answerOf(services, traded);
    }
    case "refresh_token":
      return refresh(services, settings, app, form, at);
    default:
      throw new OAuthError(
        OAuthErrorCode.UnsupportedGrantType,
        "The grants are authorization_code and refresh_token.",
      );
  }
}

/**
 * Trades a refresh token. One used before ends the connection, whoever
 * brings it back, before anything else is asked of the request. One that
 * is right and refused for what its person may not do now, or for coming
 * too often, is not used up: it is good again when they may.
 */
async function refresh(
  services: Services,
  settings: AgentSettings,
  app: KnownApp,
  form: Form,
  at: { request: RequestInfo; resource: string },
): Promise<TokenAnswer | Wait> {
  const text = needed(form, "refresh_token");
  const found = await findRefreshToken(services.db, text);
  if (!found || found.row.clientId !== app.id) throw notValid();
  const { row } = found;
  const reused = () =>
    transaction(services.db, (tx) =>
      endReused(services, tx, row.id, "refresh-token", at.request),
    );
  if (found.spent) {
    await reused();
    throw notValid();
  }
  if (
    !isLive(row, services.clock.now()) ||
    !mayUse(row, { resource: at.resource, apps: settings.apps })
  ) {
    throw notValid();
  }
  const held = storedScopes(row);
  const asked = (form.get("scope") ?? "").split(" ").filter((scope) => scope !== "");
  if (asked.some((scope) => !held.some((each) => each === scope))) {
    throw new OAuthError(OAuthErrorCode.InvalidScope, "The person did not allow that.");
  }
  const wait = await takeRequest(services, settings, { tokenId: row.id, userId: row.userId });
  if (wait) return { retryAfterSeconds: wait.retryAfterSeconds };
  if (!(await mayActThroughToken(services.db, row.userId))) throw notValid();
  const rotated = await rotateAppToken(services, row, text);
  if (rotated === null) {
    // Changed since it was found: ended, which needs nothing more, or used by a request at the same time.
    if ((await findRefreshToken(services.db, text))?.spent) await reused();
    throw notValid();
  }
  return answerOf(services, rotated);
}

function answerOf(
  services: Pick<Services, "clock">,
  made: { row: TokenRow; secrets: AppSecrets },
): TokenAnswer {
  return {
    access_token: made.secrets.access,
    token_type: "Bearer",
    expires_in: secondsLeft(made.row, services.clock.now()),
    scope: storedScopes(made.row).join(" "),
    ...(made.secrets.refresh === null ? {} : { refresh_token: made.secrets.refresh }),
  };
}

/** Ends the connection a token belongs to, as its app asks (RFC 7009). A token that is none is done already. */
export async function revoke(
  services: Services,
  app: KnownApp,
  form: Form,
  request: RequestInfo,
): Promise<void> {
  const outcome = await endAppToken(services, needed(form, "token"), app.id, request);
  if (outcome === "another's") throw notValid();
}
