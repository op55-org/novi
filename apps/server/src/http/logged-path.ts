import { decodeAddress, isStorable } from "@novi/core";
import type { HonoRequest } from "hono";

/** What the log says in place of a path it does not repeat. */
export const PATH_NOT_SHOWN = "(not shown: it holds text that cannot be saved)";

/**
 * A request's path as every line of the log says it. One whose bytes are
 * not text, or whose text Novi's database cannot hold, is refused, and what
 * is refused is not repeated, here or in the answer: the request's id finds
 * its line.
 */
export function loggedPath(request: Pick<HonoRequest, "url" | "path">): string {
  const text = decodeAddress(new URL(request.url).pathname);
  return text !== null && isStorable(text) ? request.path : PATH_NOT_SHOWN;
}
