import type { DatabaseHandle } from "../../src/db/database.ts";
import { embeddedDatabase } from "../../src/db/embedded.ts";
import type { EmbeddedClient } from "../../src/db/kept-statements.ts";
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
  client: EmbeddedClient;
  /** Runs `work` and counts what it read. */
  measure<T>(work: () => Promise<T>): Promise<Counted & { value: T }>;
  /** The rows every step of a statement goes over, those it leaves out included, as the database counts them. */
  rowsGoneOver(query: { text: string; params: unknown[] }): Promise<number>;
  /** How many times a statement goes to a table: once, or once for each row of another. */
  lookUps(query: { text: string; params: unknown[] }, table: string): Promise<number>;
}

export async function openCountedDatabase(): Promise<CountedDatabase> {
  const client = await migratedPglite();
  let counting: Counted | null = null;
  const count = (text: string, params: unknown[], rows: number) => {
    if (!counting) return;
    counting.statements++;
    counting.rows += rows;
    const table = /from\s+"?([a-z_]+)"?/i.exec(text)?.[1] ?? "(other)";
    const entry = counting.byTable[table] ?? { statements: 0, rows: 0 };
    entry.statements++;
    entry.rows += rows;
    counting.byTable[table] = entry;
    counting.queries.push({ text, params, rows });
  };
  /** What runs statements, the client or one of its transactions, with each statement counted. */
  const counts = <T extends object>(runner: T): T =>
    new Proxy(runner, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        const own = value.bind(target) as (...args: unknown[]) => Promise<unknown>;
        if (property === "query") {
          return async (text: string, params: unknown[] = [], ...rest: unknown[]) => {
            const result = (await own(text, params, ...rest)) as { rows?: unknown[] };
            count(text, params, result.rows?.length ?? 0);
            return result;
          };
        }
        if (property === "transaction") {
          return (work: (tx: object) => Promise<unknown>) => own((tx: object) => work(counts(tx)));
        }
        return own;
      },
    });
  type Step = Record<string, unknown> & { Plans?: Step[] };
  /** A statement's plan, with what running it once did. */
  const planOf = async (query: { text: string; params: unknown[] }): Promise<Step> => {
    const answer = await client.query<{ "QUERY PLAN": { Plan: Step }[] }>(
      `explain (analyze, format json) ${query.text}`,
      query.params,
    );
    const plan = answer.rows[0]?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("The statement has no plan.");
    return plan;
  };
  const counted = counts(client);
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
    async rowsGoneOver(query) {
      const over = (step: Step): number => {
        const count = (name: string) => Number(step[name] ?? 0);
        const rows =
          count("Actual Rows") +
          count("Rows Removed by Filter") +
          count("Rows Removed by Join Filter");
        return (step.Plans ?? []).reduce(
          (sum, each) => sum + over(each),
          rows * count("Actual Loops"),
        );
      };
      return over(await planOf(query));
    },
    async lookUps(query, table) {
      const to = (step: Step): number =>
        (step.Plans ?? []).reduce(
          (sum, each) => sum + to(each),
          step["Relation Name"] === table ? Number(step["Actual Loops"]) : 0,
        );
      return to(await planOf(query));
    },
  };
}
