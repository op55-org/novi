import type { PGlite } from "@electric-sql/pglite";
import { type DatabaseHandle, embeddedDatabase } from "../../src/db/database.ts";
import { migratedPglite } from "./embedded.ts";

/**
 * An in-memory application database that counts what a piece of work
 * reads: the statements it runs and the rows they answer, by table, with
 * each statement and its values kept so a test can read its plan.
 */

export interface Counted {
  statements: number;
  rows: number;
  /** By the first table each statement reads from. */
  byTable: Record<string, { statements: number; rows: number }>;
  /** Each statement with its values, in order. */
  queries: { text: string; params: unknown[]; rows: number }[];
  ms: number;
}

export interface CountedDatabase {
  database: DatabaseHandle;
  /** The client underneath, for reading plans. */
  client: PGlite;
  /** Runs `work` and counts what it read. */
  measure<T>(work: () => Promise<T>): Promise<Counted & { value: T }>;
}

export async function openCountedDatabase(): Promise<CountedDatabase> {
  const client = await migratedPglite();
  let counting: Counted | null = null;
  const counted = new Proxy(client, {
    get(target, property) {
      if (property === "query") {
        return async (text: string, params: unknown[] = [], ...rest: unknown[]) => {
          const result = (await (target.query as (...args: unknown[]) => Promise<unknown>)(
            text,
            params,
            ...rest,
          )) as { rows?: unknown[] };
          if (counting) {
            const rows = result.rows?.length ?? 0;
            counting.statements++;
            counting.rows += rows;
            const table = /from\s+"?([a-z_]+)"?/i.exec(text)?.[1] ?? "(other)";
            const entry = counting.byTable[table] ?? { statements: 0, rows: 0 };
            entry.statements++;
            entry.rows += rows;
            counting.byTable[table] = entry;
            counting.queries.push({ text, params, rows });
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    database: embeddedDatabase(counted),
    client,
    async measure(work) {
      const tally: Counted = { statements: 0, rows: 0, byTable: {}, queries: [], ms: 0 };
      counting = tally;
      const began = performance.now();
      try {
        const value = await work();
        return { ...tally, ms: Math.round(performance.now() - began), value };
      } finally {
        counting = null;
      }
    },
  };
}
