import type { NoviError } from "@novi/core";
import { createApiClient } from "./client.ts";

const sessionEndedListeners = new Set<(error: NoviError) => void>();

/**
 * The app's API client: one per page, as the browser's cookie is one per
 * page. Every request it sends belongs to the session it was sent in.
 */
export const api = createApiClient({
  onUnauthenticated: (error) => {
    for (const listener of [...sessionEndedListeners]) listener(error);
  },
});

/** Sends one request described by a route contract; see `client.ts`. */
export const call = api.call;

/** Reads the JSON-lines stream of a query run; see `client.ts`. */
export const runStream = api.runStream;

/** Asks for a file a route answers with, and reads it whole; see `client.ts`. */
export const file = api.file;

/** Stops every request on its way, for when the session they belong to ends; see `client.ts`. */
export const endRequests = api.endRequests;

/**
 * Listens for a request finding that the session has ended. Returns what
 * stops listening.
 */
export function onSessionEnded(listener: (error: NoviError) => void): () => void {
  sessionEndedListeners.add(listener);
  return () => {
    sessionEndedListeners.delete(listener);
  };
}
