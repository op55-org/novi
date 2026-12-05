import type { NoviError } from "@novi/core";
import { createApiClient } from "./client.ts";

let sessionEnded: ((error: NoviError) => void) | null = null;

/** The app's API client. */
export const api = createApiClient({ onUnauthenticated: (error) => sessionEnded?.(error) });

/** Sends one request described by a route contract; see `client.ts`. */
export const call = api.call;

/** Reads the JSON-lines stream of a query run; see `client.ts`. */
export const runStream = api.runStream;

/**
 * Sets what happens when a request finds the session has ended. The app sets
 * it once, to send the person to sign in and back.
 */
export function onSessionEnded(listener: (error: NoviError) => void): void {
  sessionEnded = listener;
}
