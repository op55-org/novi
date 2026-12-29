import { NoviError } from "@novi/core";
import type { Database } from "./database.ts";

/**
 * `services` for a read that is of no use once nobody waits for its answer:
 * its database takes no further statement after `signal` aborts, as a
 * request's does when the browser gives it up. While a server is slow to
 * answer, most searches of someone typing are given up, and the ones still
 * wanted would wait behind them. The statement under way ends by itself.
 * Only for reads: a change is finished once it is begun.
 */
export function whileWaited<S extends { db: Database }>(services: S, signal: AbortSignal): S {
  const db = new Proxy(services.db, {
    get(target, name) {
      if (signal.aborted) throw new NoviError("query-cancelled", "This request was given up.");
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...services, db };
}
