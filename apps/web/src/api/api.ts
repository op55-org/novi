import {
  authRoutes,
  type NoviError,
  type RouteContract,
  type RouteInput,
  spelledId,
} from "@novi/core";
import { createApiClient } from "./client.ts";

declare global {
  interface Window {
    /**
     * The first request for who is signed in, sent by `public/first.js`
     * while the app's code was on its way, until the app takes it or
     * another tab tells that the session changed.
     */
    noviStatus?: Promise<Response> | undefined;
  }
}

/** Sends a request, or takes the one the page's first script sent for the same. */
const send: typeof fetch = (input, init) => {
  const asked = window.noviStatus;
  if (asked === undefined || input !== authRoutes.status.path) return fetch(input, init);
  window.noviStatus = undefined;
  return asked;
};

const sessionEndedListeners = new Set<(error: NoviError) => void>();

/**
 * The app's API client: one per page, as the browser's cookie is one per
 * page. Every request it sends belongs to the session it was sent in.
 */
export const api = createApiClient({
  fetch: send,
  onUnauthenticated: (error) => {
    for (const listener of [...sessionEndedListeners]) listener(error);
  },
});

/**
 * The key of a contract's answer for an input, the same however an id in
 * the address is spelled. Without an input, the prefix that covers every
 * input of the contract.
 */
export function apiKey<R extends RouteContract>(
  contract: R,
  input?: RouteInput<R>,
): readonly unknown[] {
  if (input === undefined) return ["api", contract.path];
  const params = input.params as Record<string, unknown> | undefined;
  const spelled =
    params &&
    Object.fromEntries(
      Object.entries(params).map(([name, value]) => [
        name,
        typeof value === "string" ? spelledId(value) : value,
      ]),
    );
  return ["api", contract.path, spelled ?? null, input.query ?? null];
}

/** Sends one request described by a route contract; see `client.ts`. */
export const call = api.call;

/** Reads the JSON-lines stream of a query run; see `client.ts`. */
export const runStream = api.runStream;

/** Asks for a file a route answers with, and reads it whole; see `client.ts`. */
export const file = api.file;

/**
 * Stops every request on its way, for when the session they belong to
 * ends; see `client.ts`. The one the page's first script sent is that
 * session's too: untaken, it would name its person to the next one.
 */
export function endRequests(): void {
  window.noviStatus = undefined;
  api.endRequests();
}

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
