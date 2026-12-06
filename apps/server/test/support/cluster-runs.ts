import {
  type Query,
  ResultAssembler,
  type ResultSet,
  type RunEvent,
  routeUrl,
  runEventSchema,
  runRoutes,
} from "@novi/core";
import type { Cluster, Person } from "./cluster.ts";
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

export async function waitFor(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise and what resolves it. */
export function opening(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Whether a statement's text is one of a rebalance's writes to `source_shares`. */
export const writesShares = (text: string): boolean =>
  /^(insert into|delete from) "source_shares"/.test(text);

/** Whether a transaction was begun by a rebalance. */
export const rebalanceBegins = (text: string, where: string): boolean =>
  text === "begin" && where.includes("pipeline/shares.ts");
