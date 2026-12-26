import {
  type Query,
  ResultAssembler,
  type ResultSet,
  type RunEvent,
  routeUrl,
  runEventSchema,
  runRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { vi } from "vitest";
import { rowsOf } from "../../src/db/database.ts";
import type { Cluster, Person } from "./cluster.ts";
import type { LargeAnswer } from "./counting-driver.ts";
import { ORIGIN } from "./server.ts";

/** What a run on a cluster answered: its result, or its error. */
export interface Answer {
  result: ResultSet | null;
  error: { code: string; message: string } | null;
}

/** Runs an ad-hoc query on a server as a person, and reads its stream to the end. */
export async function run(
  on: Cluster,
  server: number,
  person: Person,
  query: Query,
  fresh = false,
): Promise<Answer> {
  const client = on.client(server, person);
  const response = await client.call(runRoutes.adHoc, {
    body: { query, ...(fresh ? { fresh: true } : {}) },
  });
  if (response.status !== 200 || typeof response.body !== "string") {
    throw new Error(`The run answered ${response.status}: ${JSON.stringify(response.body)}`);
  }
  const events = response.body
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => runEventSchema.parse(JSON.parse(line)) as RunEvent);
  const assembler = new ResultAssembler();
  let result: ResultSet | null = null;
  let error: { code: string; message: string } | null = null;
  for (const event of events) {
    const assembled = assembler.add(event);
    if (event.type === "result") result = assembled ?? null;
    if (event.type === "error") error = event.error;
  }
  return { result, error };
}

/** What an answer came to: its error, how many rows it has, and whether it was cut. */
export const whole = (answer: Answer) => [
  answer.error,
  answer.result?.rowCount,
  answer.result?.truncated,
];

/** Gives the source's statements large answers: those whose text or values hold a marker. */
export function answerLarge(on: Cluster, answers: Record<string, LargeAnswer>): void {
  on.source.large = (text, params) => {
    for (const [marker, answer] of Object.entries(answers)) {
      if (text.includes(`'${marker}'`) || params.some((value) => String(value) === marker)) {
        return answer;
      }
    }
    return null;
  };
}

/** Starts an ad-hoc run and reads its stream by hand, so the test can close it. */
export async function open(on: Cluster, server: number, person: Person, query: Query) {
  const client = on.client(server, person);
  const novi = on.servers[server]?.novi;
  if (!novi) throw new Error("No such server.");
  const response = await novi.app.request(
    routeUrl(runRoutes.adHoc.path),
    {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-type": "application/json",
        cookie: client.cookie ?? "",
      },
      body: JSON.stringify({ query }),
    },
    { incoming: { socket: { remoteAddress: "203.0.113.5" } } },
  );
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  // The first line says the run started.
  await reader.read();
  return reader;
}

/**
 * Moves the clock of every server to `leftMs` before the results they keep
 * expire, inside the time a read starts a refresh in (`refreshWindowMs`:
 * the last minute of a lifetime of ten minutes or more), and holds it
 * there, so no test races to ask before they do. The database's own clock
 * stays. `vi.restoreAllMocks()` puts the clocks back.
 */
export async function nearExpiry(on: Cluster, leftMs = 30_000): Promise<void> {
  const [row] = rowsOf(
    await on.db.execute(
      sql`select (extract(epoch from (min(expires_at) - now())) * 1000)::float8 as left_ms
          from stored_results where kind = 'cache'`,
    ),
  );
  const ahead = Number(row?.left_ms) - leftMs;
  if (!(ahead > 0)) throw new Error(`Nothing kept for longer than ${leftMs} ms: ${ahead}.`);
  const then = Date.now() + ahead;
  for (const { novi } of on.servers) {
    vi.spyOn(novi.services.clock, "now").mockImplementation(() => new Date(then));
  }
}

/** Whether a statement's text is one of a rebalance's writes to `source_shares`. */
export const writesShares = (text: string): boolean =>
  /^(insert into|delete from) "source_shares"/.test(text);

/** Whether a transaction was begun by a rebalance. */
export const rebalanceBegins = (text: string, where: string): boolean =>
  text === "begin" && where.includes("pipeline/shares.ts");
