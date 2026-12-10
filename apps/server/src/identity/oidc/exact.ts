import type { Json } from "@novi/core";
import type { OutboundFetch } from "../outbound.ts";

/**
 * Claims with their numbers as the provider wrote them. A whole number a
 * double cannot hold (above 2^53, as some providers' numeric ids are)
 * would become another number if parsed as one; it is kept as its digits,
 * as text, so an attribute that row policies read is the provider's value.
 */

/** `JSON.parse`'s reviver with the source text of each value (Node 21 and later). */
type SourceReviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

/** Parses JSON, keeping each whole number a double cannot hold exactly as its digits. */
export function parseExactJson(text: string): Json {
  const parse = JSON.parse as (text: string, reviver: SourceReviver) => Json;
  return parse(text, (_key, value, context) => {
    const source = context?.source;
    if (
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      source !== undefined &&
      /^-?\d+$/.test(source)
    ) {
      return source;
    }
    return value;
  });
}

/** A JWT's payload, parsed exactly. Only for a token whose signature was already checked. */
export function exactPayload(jwt: string): Record<string, Json> | null {
  const [, payload] = jwt.split(".");
  if (payload === undefined) return null;
  try {
    const parsed = parseExactJson(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A fetch whose JSON answers from `url` have their numbers kept exactly:
 * re-written with each whole number a double cannot hold as its digits in
 * a string, before the library that asked parses them.
 */
export function exactJsonFrom(url: string | undefined, fetcher: OutboundFetch): OutboundFetch {
  if (url === undefined) return fetcher;
  const target = new URL(url).href;
  return async (input, init) => {
    const response = await fetcher(input, init);
    const type = response.headers.get("content-type") ?? "";
    if (new URL(input).href !== target || !/[/+]json\b/i.test(type)) return response;
    const text = await response.text();
    let body = text;
    try {
      body = JSON.stringify(parseExactJson(text));
    } catch {
      // Not JSON after all: the library says so as it would have.
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
