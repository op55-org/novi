import { type AgentBudget, type AgentSettings, NoviError } from "@novi/core";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { agentUsage } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { firstInWindow } from "../identity/rate-limit.ts";
import type { Services } from "../services.ts";

/**
 * Budgets: what agents may use in a day, per token and per person, counted
 * in the application database so every server counts the same (as rate
 * limits are). Each key's day is a fixed window begun by its first call,
 * begun and judged on the database's clock, which every server shares: a
 * server whose own clock is ahead or behind would end everyone's day early
 * or late.
 *
 * A call is counted before it runs, in one statement that also reads the
 * counters, and refused when either budget is spent. The statements a call
 * runs at data sources are counted the same way, all of them together
 * before the first runs: in one transaction, a conditional statement
 * takes them from the token's budget and another from the person's, and
 * when either has too few left the transaction takes none from either and
 * the call is refused. So calls at once never run more statements than
 * the budgets hold, and a call refused leaves them as they were. What a call
 * returned and read (rows and bytes returned, and the bytes its statements
 * read where the data source says) is added when it ends: a call already
 * running when one of those runs out finishes, so they can be passed by
 * what calls running at once return.
 *
 * Once a budget is spent, a call is refused on a read of the counters and
 * writes nothing: an agent that keeps calling costs the database a read
 * each time, and its refusals are recorded once in the budget's window
 * (`firstRefusal`), not once each.
 */

/** How long a budget's window lasts. */
export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;

/** The window as the database counts it. */
const WINDOW = sql`make_interval(secs => ${BUDGET_WINDOW_MS / 1000})`;

/** What one call returned and read, added when it ends (its statements are taken as they run). */
export interface Usage {
  rows: number;
  bytes: number;
  bytesRead: number;
}

export const NO_USAGE: Usage = { rows: 0, bytes: 0, bytesRead: 0 };

interface Counted {
  key: string;
  windowStart: Date;
  calls: number;
  statements: number;
  rows: number;
  bytes: number;
  bytesRead: number;
  /** Milliseconds until the window ends, on the database's clock. */
  leftMs: number;
}

/** A call counted against its token's and its person's budgets. */
export interface CountedCall {
  /**
   * Takes `count` statements from the token's budget and the person's,
   * before any of them runs: all from both, or, when either has fewer
   * left (`BudgetSpent`), none from either.
   */
  takeStatements(count: number): Promise<void>;
  /** Adds what the call returned and read. Safe to call once; a failure is logged, never thrown. */
  charge(usage: Usage): Promise<void>;
}

/** The counters of these keys as they are, each with whether its window has ended. */
async function readCounters(
  services: Pick<Services, "db">,
  keys: readonly string[],
): Promise<Map<string, Counted & { ended: boolean }>> {
  const rows = await services.db
    .select({
      key: agentUsage.key,
      windowStart: agentUsage.windowStart,
      calls: agentUsage.calls,
      statements: agentUsage.statements,
      rows: agentUsage.rows,
      bytes: agentUsage.bytes,
      bytesRead: agentUsage.bytesRead,
      leftMs: sql<number>`(extract(epoch from (${agentUsage.windowStart} + ${WINDOW} - now())) * 1000)::float8`,
      ended: sql<boolean>`${agentUsage.windowStart} <= now() - ${WINDOW}`,
    })
    .from(agentUsage)
    .where(inArray(agentUsage.key, [...keys]));
  return new Map(
    rows.map((row) => [row.key, { ...row, leftMs: Number(row.leftMs), ended: Boolean(row.ended) }]),
  );
}

async function countCall(services: Pick<Services, "db">, key: string): Promise<Counted> {
  // To the millisecond, as a charge finds the window again by it.
  const now = sql`date_trunc('milliseconds', now())`;
  const fresh = sql`${agentUsage.windowStart} <= now() - ${WINDOW}`;
  const [row] = await services.db
    .insert(agentUsage)
    .values({ key, windowStart: now, calls: 1 })
    .onConflictDoUpdate({
      target: agentUsage.key,
      set: {
        windowStart: sql`case when ${fresh} then ${now} else ${agentUsage.windowStart} end`,
        calls: sql`case when ${fresh} then 1 else ${agentUsage.calls} + 1 end`,
        statements: sql`case when ${fresh} then 0 else ${agentUsage.statements} end`,
        rows: sql`case when ${fresh} then 0 else ${agentUsage.rows} end`,
        bytes: sql`case when ${fresh} then 0 else ${agentUsage.bytes} end`,
        bytesRead: sql`case when ${fresh} then 0 else ${agentUsage.bytesRead} end`,
      },
    })
    .returning({
      key: agentUsage.key,
      windowStart: agentUsage.windowStart,
      calls: agentUsage.calls,
      statements: agentUsage.statements,
      rows: agentUsage.rows,
      bytes: agentUsage.bytes,
      bytesRead: agentUsage.bytesRead,
      leftMs: sql<number>`(extract(epoch from (${agentUsage.windowStart} + ${WINDOW} - now())) * 1000)::float8`,
    });
  if (!row) throw new Error("Counting a call returned nothing.");
  return { ...row, leftMs: Number(row.leftMs) };
}

/**
 * Takes `count` statements from a key's budget in one conditional
 * statement: counted in the key's day as it is now (one begun if it ended,
 * as a call begins one), and only while at most `budget` are taken in it
 * after. The counter as it is after, or null when too few were left.
 */
async function takeStatementsOf(
  executor: Executor,
  key: string,
  budget: number,
  count: number,
): Promise<Counted | null> {
  if (count > budget) return null;
  const now = sql`date_trunc('milliseconds', now())`;
  const fresh = sql`${agentUsage.windowStart} <= now() - ${WINDOW}`;
  const [row] = await executor
    .insert(agentUsage)
    .values({ key, windowStart: now, calls: 0, statements: count })
    .onConflictDoUpdate({
      target: agentUsage.key,
      set: {
        windowStart: sql`case when ${fresh} then ${now} else ${agentUsage.windowStart} end`,
        calls: sql`case when ${fresh} then 0 else ${agentUsage.calls} end`,
        statements: sql`case when ${fresh} then ${count} else ${agentUsage.statements} + ${count} end`,
        rows: sql`case when ${fresh} then 0 else ${agentUsage.rows} end`,
        bytes: sql`case when ${fresh} then 0 else ${agentUsage.bytes} end`,
        bytesRead: sql`case when ${fresh} then 0 else ${agentUsage.bytesRead} end`,
      },
      // Decided on the row as it is once locked, so statements at once cannot pass it.
      setWhere: sql`${fresh} or ${agentUsage.statements} + ${count} <= ${budget}`,
    })
    .returning({
      key: agentUsage.key,
      windowStart: agentUsage.windowStart,
      calls: agentUsage.calls,
      statements: agentUsage.statements,
      rows: agentUsage.rows,
      bytes: agentUsage.bytes,
      bytesRead: agentUsage.bytesRead,
      leftMs: sql<number>`(extract(epoch from (${agentUsage.windowStart} + ${WINDOW} - now())) * 1000)::float8`,
    });
  return row ? { ...row, leftMs: Number(row.leftMs) } : null;
}

/**
 * The first part of a budget that is spent, or null, for a call counted in
 * `counted` (`calls` includes it) or, with `uncounted`, for one about to
 * be. Every call counts against calls and the data returned or kept in
 * drafts; a call that reads a data source against queries, rows, and data
 * read too, so a spent budget of rows leaves an agent its metadata.
 */
function spent(
  counted: Counted,
  budget: AgentBudget,
  readsData: boolean,
  uncounted = false,
): string | null {
  if (counted.calls + (uncounted ? 1 : 0) > budget.calls) return "tool calls";
  if (counted.bytes >= budget.bytes) return "data returned or kept in drafts";
  if (!readsData) return null;
  if (counted.statements >= budget.statements) return "queries";
  if (counted.rows >= budget.rows) return "rows";
  if (budget.bytesRead !== null && counted.bytesRead >= budget.bytesRead) return "data read";
  return null;
}

/**
 * A call refused because a budget is spent: `rate-limited`, saying when it
 * is renewed, and which budget's window it was refused in, for recording
 * the refusal once in that window.
 */
export class BudgetSpent extends NoviError {
  /** The spent budget's counter and the start of its window. */
  readonly window: { key: string; start: Date };

  /**
   * `short`, for statements a call needs more of than are left: how many
   * are left (more than none) and how many it needs.
   */
  constructor(
    counted: Counted,
    whose: string,
    part: string,
    short?: { left: number; needed: number },
  ) {
    const seconds = Math.max(1, Math.ceil(counted.leftMs / 1000));
    const hours = Math.ceil(seconds / 3600);
    const state =
      short === undefined
        ? "is spent"
        : `has ${short.left} left, and this query needs ${short.needed}, one for each part it is read in`;
    super(
      "rate-limited",
      `${whose} budget of ${part} for the day ${state}. It renews in ${hours === 1 ? "an hour" : `${hours} hours`}; try again then, or ask an administrator for a larger budget.`,
      { details: { retryAfterSeconds: seconds } },
    );
    this.window = { key: counted.key, start: counted.windowStart };
  }
}

/**
 * Counts one call against the token's and the person's budgets, and
 * refuses it (`BudgetSpent`, with when to try again) when either is spent.
 * A call refused because a budget was spent before it is refused on a read
 * and not counted; one that spends it as it is counted stays counted.
 */
export async function takeCall(
  services: Pick<Services, "db" | "logger">,
  settings: AgentSettings,
  who: { tokenId: string; userId: string },
  readsData: boolean,
): Promise<CountedCall> {
  const keys = { token: `token:${who.tokenId}`, person: `person:${who.userId}` };
  const before = await readCounters(services, [keys.token, keys.person]);
  for (const [key, budget, whose] of [
    [keys.token, settings.tokenBudget, "This token's"],
    [keys.person, settings.personBudget, "Your"],
  ] as const) {
    const counted = before.get(key);
    if (!counted || counted.ended) continue;
    const part = spent(counted, budget, readsData, true);
    if (part) throw new BudgetSpent(counted, whose, part);
  }
  const token = await countCall(services, keys.token);
  const tokenSpent = spent(token, settings.tokenBudget, readsData);
  if (tokenSpent) throw new BudgetSpent(token, "This token's", tokenSpent);
  const person = await countCall(services, keys.person);
  const personSpent = spent(person, settings.personBudget, readsData);
  if (personSpent) throw new BudgetSpent(person, "Your", personSpent);
  let charged = false;
  return {
    async takeStatements(count) {
      if (count <= 0) return;
      const budgets = [
        [keys.token, settings.tokenBudget, "This token's"],
        [keys.person, settings.personBudget, "Your"],
      ] as const;
      const refused = await transaction(services.db, async (tx) => {
        for (const [key, budget, whose] of budgets) {
          if (await takeStatementsOf(tx, key, budget.statements, count)) continue;
          // Gives back what the token's took, with the transaction.
          throw new TooFew(key, whose, budget.statements);
        }
        return null;
      }).catch((error: unknown) => {
        if (error instanceof TooFew) return error;
        throw error;
      });
      if (!refused) return;
      // Said with when its day ends and what is left, as the counter is now.
      const now = (await readCounters(services, [refused.key])).get(refused.key);
      const counted = now ?? (refused.key === keys.token ? token : person);
      const left = refused.budget - (now?.ended ? 0 : counted.statements);
      throw new BudgetSpent(
        counted,
        refused.whose,
        "queries",
        left > 0 ? { left, needed: count } : undefined,
      );
    },
    async charge(usage) {
      if (charged) return;
      charged = true;
      if (usage.rows === 0 && usage.bytes === 0 && usage.bytesRead === 0) return;
      try {
        for (const counted of [token, person]) {
          await services.db
            .update(agentUsage)
            .set({
              rows: sql`${agentUsage.rows} + ${usage.rows}`,
              bytes: sql`${agentUsage.bytes} + ${usage.bytes}`,
              bytesRead: sql`${agentUsage.bytesRead} + ${usage.bytesRead}`,
            })
            .where(
              and(eq(agentUsage.key, counted.key), eq(agentUsage.windowStart, counted.windowStart)),
            );
        }
      } catch (error) {
        services.logger.warn("Charging an agent's call to its budget failed.", { error });
      }
    },
  };
}

/** Ends the transaction taking statements, naming the budget that had too few left. */
class TooFew extends Error {
  readonly key: string;
  readonly whose: string;
  /** The statements the budget holds in a day. */
  readonly budget: number;

  constructor(key: string, whose: string, budget: number) {
    super(`The budget ${key} has too few statements left.`);
    this.key = key;
    this.whose = whose;
    this.budget = budget;
  }
}

/**
 * Whether this is the first refusal in a spent budget's window, noting it
 * if so: a refusal is recorded once in a window, however often the agent
 * calls. A refusal after the first is found by a read, and writes nothing.
 */
export function firstRefusal(
  services: Pick<Services, "db">,
  spentBudget: BudgetSpent,
): Promise<boolean> {
  const { key, start } = spentBudget.window;
  return firstInWindow(
    services,
    "agent-budget-refused",
    `${key}@${start.getTime()}`,
    BUDGET_WINDOW_MS,
  );
}

/** Deletes counters whose windows ended a day ago. Run by the pruning job. */
export async function pruneUsage(services: Pick<Services, "db">): Promise<void> {
  await services.db
    .delete(agentUsage)
    .where(lt(agentUsage.windowStart, sql`now() - 2 * ${WINDOW}`));
}
