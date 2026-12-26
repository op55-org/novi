import {
  MAX_REDIRECT_ADDRESSES,
  redirectAddressProblem,
  textProblems,
  withoutHiddenCharacters,
} from "@novi/core";
import { z } from "zod";

/**
 * What an app says of itself, whether it registers (RFC 7591) or is
 * identified by a document (OAuth Client ID Metadata Document): the parts
 * Novi reads, held to what Novi does. All of it is the app's own claim, and
 * data: a logo, a home page, a policy, and anything else it names are not
 * read, fetched, or shown.
 */

const listOf = z.array(z.string().max(2_000)).max(100);

/** The parts read; what else is there is left alone, as both documents ask. */
const claimSchema = z.looseObject({
  client_id: z.string().max(2_000).optional(),
  client_name: z.string().max(2_000).optional(),
  redirect_uris: listOf.optional(),
  grant_types: listOf.optional(),
  response_types: listOf.optional(),
  token_endpoint_auth_method: z.string().max(100).optional(),
  token_endpoint_auth_methods_supported: listOf.optional(),
  client_secret: z.unknown().optional(),
});
export type AppClaim = z.infer<typeof claimSchema>;

/**
 * What an app says of itself, or null when it is no such document, or says
 * what is kept of it in text Novi's database cannot hold.
 */
export function readClaim(json: unknown): AppClaim | null {
  const parsed = claimSchema.safeParse(json);
  if (!parsed.success) return null;
  const { client_name, redirect_uris } = parsed.data;
  return textProblems({ client_name, redirect_uris }).length > 0 ? null : parsed.data;
}

/** The longest name of an app that is kept and shown. */
const MAX_NAME = 80;

/** An app's name as it gave it, made fit to keep and show in one line; null when nothing is left of it. */
export function claimedName(name: string | undefined): string | null {
  const clean = withoutHiddenCharacters(name ?? "")
    .replace(/\s+/g, " ")
    .trim();
  // By code point, so a character is never cut in half.
  const kept = [...clean].slice(0, MAX_NAME).join("").trim();
  return kept === "" ? null : kept;
}

/** Of the addresses an app names, those a person may be sent back to, each once. */
export function usableAddresses(addresses: readonly string[] | undefined): string[] {
  const usable = (addresses ?? []).filter((address) => redirectAddressProblem(address) === null);
  return [...new Set(usable)].slice(0, MAX_REDIRECT_ADDRESSES);
}

/** Whether an app wants to sign people in the one way there is: by a code sent to its address. */
export function wantsCodes(claim: AppClaim): boolean {
  return (
    (claim.grant_types?.includes("authorization_code") ?? true) &&
    (claim.response_types?.includes("code") ?? true)
  );
}

/** Whether an app asks for refresh tokens. One that names no grants asks for none (RFC 7591, 2). */
export function wantsRefresh(claim: AppClaim): boolean {
  return claim.grant_types?.includes("refresh_token") ?? false;
}
