import { type AgentBudget, type AgentSettings, NoviError } from "@novi/core";
import { and, eq, lt, sql } from "drizzle-orm";
import { agentUsage } from "../db/schema.ts";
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
 * counters, and refused when either budget is spent; what it used (its
 * statements, rows and bytes returned, and the bytes its statements read
 * where the data source says) is added when it ends. A call already running
 * when a budget runs out finishes, so a budget can be passed by what calls
 * running at once return.
 */

/** How long a budget's window lasts. */
export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;

/** The window as the database counts it. */
const WINDOW = sql`make_interval(secs => ${BUDGET_WINDOW_MS / 1000})`;

/** What one call used beyond being a call. */
export interface Usage {
  statements: number;
  rows: number;
  bytes: number;
  bytesRead: number;
}

export const NO_USAGE: Usage = { statements: 0, rows: 0, bytes: 0, bytesRead: 0 };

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
  /** Adds what the call used. Safe to call once; a failure is logged, never thrown. */
  charge(usage: Usage): Promise<void>;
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
 * The first part of a budget that is spent, or null. Every call counts
 * against calls and the data returned; a call that reads a data source
 * against queries, rows, and data read too, so a spent budget of rows
 * leaves an agent its metadata.
 */
function spent(counted: Counted, budget: AgentBudget, readsData: boolean): string | null {
  if (counted.calls > budget.calls) return "tool calls";
  if (counted.bytes >= budget.bytes) return "data returned";
  if (!readsData) return null;
  if (counted.statements >= budget.statements) return "queries";
  if (counted.rows >= budget.rows) return "rows";
  if (budget.bytesRead !== null && counted.bytesRead >= budget.bytesRead) return "data read";
  return null;
}

/** The refusal for a spent budget, saying when it is renewed. */
function refusal(counted: Counted, whose: string, part: string): NoviError {
  const seconds = Math.max(1, Math.ceil(counted.leftMs / 1000));
  const hours = Math.ceil(seconds / 3600);
  return new NoviError(
    "rate-limited",
    `${whose} budget of ${part} for the day is spent. It renews in ${hours === 1 ? "an hour" : `${hours} hours`}; try again then, or ask an administrator for a larger budget.`,
    { details: { retryAfterSeconds: seconds } },
  );
}

/**
 * Counts one call against the token's and the person's budgets, and
 * refuses it (`rate-limited`, with when to try again) when either is spent.
 * A refused call stays counted.
 */
export async function takeCall(
  services: Pick<Services, "db" | "logger">,
  settings: AgentSettings,
  who: { tokenId: string; userId: string },
  readsData: boolean,
): Promise<CountedCall> {
  const keys = { token: `token:${who.tokenId}`, person: `person:${who.userId}` };
  const token = await countCall(services, keys.token);
  const tokenSpent = spent(token, settings.tokenBudget, readsData);
  if (tokenSpent) throw refusal(token, "This token's", tokenSpent);
  const person = await countCall(services, keys.person);
  const personSpent = spent(person, settings.personBudget, readsData);
  if (personSpent) throw refusal(person, "Your", personSpent);
  let charged = false;
  return {
    async charge(usage) {
      if (charged) return;
      charged = true;
      if (
        usage.statements === 0 &&
        usage.rows === 0 &&
        usage.bytes === 0 &&
        usage.bytesRead === 0
      ) {
        return;
      }
      try {
        for (const counted of [token, person]) {
          await services.db
            .update(agentUsage)
            .set({
              statements: sql`${agentUsage.statements} + ${usage.statements}`,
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

/** Deletes counters whose windows ended a day ago. Run by the pruning job. */
export async function pruneUsage(services: Pick<Services, "db">): Promise<void> {
  await services.db
    .delete(agentUsage)
    .where(lt(agentUsage.windowStart, sql`now() - 2 * ${WINDOW}`));
}
