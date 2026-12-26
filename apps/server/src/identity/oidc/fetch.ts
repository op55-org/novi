import type * as client from "openid-client";
import type { OutboundFetch } from "../outbound.ts";

/** The checked outbound fetch, called as `openid-client` calls a fetch of one's own. */
export function libraryFetch(fetch: OutboundFetch): client.CustomFetch {
  return (url, { method, headers, body, signal }) =>
    fetch(url, { method, headers, body: plainBody(body), signal: signal ?? null });
}

/** A body the library sends (a form, as `URLSearchParams`), as text or bytes. */
function plainBody(body: client.FetchBody): string | Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string" || body instanceof Uint8Array) return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new TypeError("A request to a provider streams its body, which Novi does not send.");
}
