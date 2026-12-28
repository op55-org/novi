import type { DatabaseHandle } from "../../src/db/database.ts";
import { embeddedDatabase } from "../../src/db/embedded.ts";
import { migratedPglite } from "./embedded.ts";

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
  /**
   * Gives up the next `times` transactions that run a statement matching
   * `statement`, as the database gives one up for another: each runs its
   * work whole, is rolled back, and fails with SQLSTATE `state`.
   */
  giveUp(rule: { statement: RegExp; times: number; state: "40P01" | "40001" }): {
    /** How many were given up so far. */
    count(): number;
  };
  /** The statements of each transaction that ends from now on, failed or not, in the order they ran. */
  record(): { transactions(): string[][] };
}

interface GiveUp {
  statement: RegExp;
  left: number;
  state: string;
  done: number;
}

interface Waiting {
  point: { transaction: true } | { statement: RegExp };
  reached: () => void;
  released: Promise<void>;
}

export async function openGatedDatabase(): Promise<{ database: DatabaseHandle; gate: Gate }> {
  const client = await migratedPglite();
  const waiting: Waiting[] = [];
  const givingUp: GiveUp[] = [];
  const records: string[][][] = [];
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
        return async (work: (tx: unknown) => Promise<unknown>) => {
          const wait = take("transaction", "");
          if (wait) await wait;
          return target.transaction(async (tx) => {
            const ran: string[] = [];
            const watched = new Proxy(tx, {
              get(inner, name) {
                const value = Reflect.get(inner, name, inner) as unknown;
                if (name !== "query" || typeof value !== "function") {
                  return typeof value === "function" ? value.bind(inner) : value;
                }
                return (text: string, ...rest: unknown[]) => {
                  ran.push(text);
                  return (value as (...args: unknown[]) => Promise<unknown>).call(
                    inner,
                    text,
                    ...rest,
                  );
                };
              },
            });
            let answer: unknown;
            try {
              answer = await work(watched);
            } finally {
              for (const record of records) record.push(ran);
            }
            const rule = givingUp.find(
              (each) => each.left > 0 && ran.some((text) => each.statement.test(text)),
            );
            if (rule) {
              rule.left--;
              rule.done++;
              throw Object.assign(new Error("The transaction was given up for another."), {
                code: rule.state,
              });
            }
            return answer;
          });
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
    giveUp({ statement, times, state }) {
      const rule: GiveUp = { statement, left: times, state, done: 0 };
      givingUp.push(rule);
      return { count: () => rule.done };
    },
    record() {
      const record: string[][] = [];
      records.push(record);
      return { transactions: () => record };
    },
  };
  return { database: embeddedDatabase(gated), gate };
}
