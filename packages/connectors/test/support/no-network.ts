import { AsyncLocalStorage } from "node:async_hooks";
import { Socket } from "node:net";
import type { SyncedContext } from "../../src/index.ts";

/**
 * The network closed to a kind's tests, as the contract asks: a kind
 * reaches its service only through `SyncedContext.fetch`. While closed,
 * every TCP connection (and so TLS, HTTP, `fetch`, and any SDK built on
 * them) fails unless it is opened inside a request made through a context
 * that `throughFetch` gave, which is what the server's fetch is.
 */

const allowed = new AsyncLocalStorage<true>();

/** Connections refused while the network was closed, for a test to look at. */
export const refused: string[] = [];

/**
 * Closes the network to everything but `throughFetch`; returns what opens
 * it again (for `afterAll`).
 */
export function closeNetwork(): () => void {
  const connect = Socket.prototype.connect;
  const closed = function (this: Socket, ...args: unknown[]): Socket {
    if (allowed.getStore() !== true) {
      const where = JSON.stringify(args[0] ?? null).slice(0, 200);
      refused.push(where);
      throw new Error(`A synced source kind opened a connection outside context.fetch: ${where}`);
    }
    return (connect as (...given: unknown[]) => Socket).apply(this, args);
  };
  Socket.prototype.connect = closed as typeof connect;
  return () => {
    Socket.prototype.connect = connect;
  };
}

/** `context` with its requests allowed through the closed network. */
export function throughFetch(context: SyncedContext): SyncedContext {
  return {
    ...context,
    fetch: (url, request) => allowed.run(true, () => context.fetch(url, request)),
  };
}

/** Runs `work` with connections allowed: a test's own setup, never a kind's code. */
export function withNetwork<T>(work: () => Promise<T>): Promise<T> {
  return allowed.run(true, work);
}
