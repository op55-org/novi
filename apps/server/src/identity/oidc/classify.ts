import * as client from "openid-client";
import { outboundCause } from "../outbound.ts";
import { SignInError } from "../providers.ts";
import type { OidcProblem } from "./problems.ts";

/**
 * What an error from `openid-client` means, in Novi's terms. It reads the
 * library's own error codes and messages and the OAuth error code a
 * provider answered with, to choose Novi's words; none of it is repeated.
 */

interface Seen {
  codes: Set<string>;
  messages: string[];
  claim: string | null;
}

/** The codes, library messages, and claim named along an error's chain of causes. */
function walk(error: unknown): Seen {
  const seen: Seen = { codes: new Set(), messages: [], claim: null };
  for (let current = error, depth = 0; depth < 8; depth++) {
    if (typeof current !== "object" || current === null) break;
    const record = current as Record<string, unknown>;
    if (typeof record.code === "string") seen.codes.add(record.code);
    if (current instanceof Error) seen.messages.push(current.message);
    if (seen.claim === null && typeof record.claim === "string") seen.claim = record.claim;
    current = record.cause;
  }
  return seen;
}

const has = (seen: Seen, text: string) => seen.messages.some((message) => message.includes(text));

/** The failure and problem of an error met while completing a sign-in. */
export function classifyCompletion(error: unknown): SignInError {
  if (error instanceof SignInError) return error;
  if (outboundCause(error)) return new SignInError("unreachable");
  if (error instanceof client.AuthorizationResponseError) {
    // The provider answered the authorization request with an error: the person declined, or it refused.
    return new SignInError(error.error === "access_denied" ? "cancelled" : "refused");
  }
  if (error instanceof client.ResponseBodyError) {
    // The token or user information endpoint answered with an OAuth error.
    const problem: OidcProblem | null =
      error.error === "invalid_client" || error.error === "unauthorized_client"
        ? "client"
        : error.error === "invalid_grant"
          ? "code"
          : null;
    return new SignInError("refused", problem);
  }
  if (error instanceof client.WWWAuthenticateChallengeError) {
    return new SignInError("refused", "client");
  }
  const seen = walk(error);
  // The library's own time limit ran out before Novi's.
  if (seen.codes.has("OAUTH_TIMEOUT") || seen.codes.has("OAUTH_ABORT")) {
    return new SignInError("unreachable");
  }
  return new SignInError("invalid-response", problemOf(seen));
}

function problemOf(seen: Seen): OidcProblem {
  if (seen.codes.has("OAUTH_JWT_TIMESTAMP_CHECK_FAILED")) return "token-expired";
  if (seen.codes.has("OAUTH_KEY_SELECTION_FAILED")) return "unknown-key";
  if (seen.codes.has("OAUTH_UNSUPPORTED_OPERATION") || has(seen, 'unexpected JWT "alg"')) {
    return "unsigned";
  }
  if (has(seen, "signature verification failed")) return "signature";
  if (seen.codes.has("OAUTH_JWT_CLAIM_COMPARISON_FAILED")) {
    if (seen.claim === "iss") return "issuer";
    if (seen.claim === "aud" || seen.claim === "azp") return "audience";
    if (seen.claim === "nonce") return "nonce";
    return "malformed";
  }
  if (has(seen, '"iss" (issuer)')) return "issuer";
  if (has(seen, '"sub" property')) return "subject";
  if (has(seen, '"id_token"')) return "no-id-token";
  return "malformed";
}
