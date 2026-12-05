import { PGlite } from "@electric-sql/pglite";
import { type DatabaseHandle, embeddedDatabase } from "../../src/db/database.ts";

/**
 * An in-memory database whose statements and transactions can be held at
 * the point of a race, for tests that interleave two operations.
 *
 * PGlite runs one statement at a time and one transaction at a time, so a
 * transaction held before it begins lets another operation run whole in
 * between, which is the interleaving a race needs; a statement held inside
 * a transaction would hold up everything else, as a row lock would.
 */

export interface Held {
  /** Resolves when an operation reaches the held point (and waits there). */
  reached: Promise<void>;
  /** Lets it go on. */
  release(): void;
}

export interface Gate {
  /**
   * Holds the next transaction to begin, or the next statement outside a
   * transaction whose text matches, until released.
   */
  hold(point: { transaction: true } | { statement: RegExp }): Held;
}

interface Waiting {
  point: { transaction: true } | { statement: RegExp };
  reached: () => void;
  released: Promise<void>;
}

export async function openGatedDatabase(): Promise<{ database: DatabaseHandle; gate: Gate }> {
  const client = await PGlite.create();
  const waiting: Waiting[] = [];
  const take = (kind: "transaction" | "statement", text: string): Promise<void> | null => {
    const index = waiting.findIndex(({ point }) =>
      "transaction" in point
        ? kind === "transaction"
        : kind === "statement" && point.statement.test(text),
    );
    if (index < 0) return null;
    const [found] = waiting.splice(index, 1);
    found?.reached();
    return found?.released ?? null;
  };
  const gated = new Proxy(client, {
    get(target, property) {
      if (property === "query") {
        return async (text: string, ...rest: unknown[]) => {
          const wait = take("statement", text);
          if (wait) await wait;
          return (target.query as (...args: unknown[]) => Promise<unknown>)(text, ...rest);
        };
      }
      if (property === "transaction") {
        return async (...args: unknown[]) => {
          const wait = take("transaction", "");
          if (wait) await wait;
          return (target.transaction as (...args: unknown[]) => Promise<unknown>)(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const gate: Gate = {
    hold(point) {
      let release!: () => void;
      let reached!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reachedPromise = new Promise<void>((resolve) => {
        reached = resolve;
      });
      waiting.push({ point, reached, released });
      return { reached: reachedPromise, release };
    },
  };
  return { database: embeddedDatabase(gated), gate };
}
