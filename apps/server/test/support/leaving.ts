import { call, col, type StructuredQuery } from "@novi/core";
import type { CombinedWorld } from "./combined-world.ts";
import { ORIGIN, type TestClient } from "./server.ts";

/** How a run ended for the person who started it. */
export type Answer = "answered" | "left" | { error: string };

/**
 * A run as the app starts one; its answer: "answered", the error's code, or
 * "left" once `signal` aborts (the person left, or pressed Stop, which
 * closes the run's request). A request made in the process has no connection to close, so
 * the one who left stops reading rather than waiting for an end of the
 * answer nobody sends.
 */
export async function startRun(
  world: CombinedWorld,
  who: TestClient,
  query: StructuredQuery,
  signal?: AbortSignal,
): Promise<Answer> {
  const left = new Promise<"left">((resolve) => {
    if (signal?.aborted) resolve("left");
    signal?.addEventListener("abort", () => resolve("left"), { once: true });
  });
  return Promise.race([left, answerOf(world, who, query, signal)]);
}

async function answerOf(
  world: CombinedWorld,
  who: TestClient,
  query: StructuredQuery,
  signal?: AbortSignal,
): Promise<Answer> {
  try {
    const response = await world.server.app.request("/api/v1/queries/run", {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-type": "application/json",
        ...(who.cookie ? { cookie: who.cookie } : {}),
      },
      body: JSON.stringify({ query }),
    });
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; error?: { code: string } });
    const error = events.find((event) => event.type === "error");
    if (error?.error) return { error: error.error.code };
    if (events.some((event) => event.type === "result")) return "answered";
    return { error: `none, after ${events.map((event) => event.type).join(", ")}` };
  } catch {
    return "left";
  }
}

const count = { name: "n", expr: call("count", []) };

/** The rows of `table` of Shop, counted: one data source. */
export const countOf = (world: CombinedWorld, table: string): StructuredQuery => ({
  ...world.table("shop", table),
  stages: [{ aggregations: [count] }],
});

/** Orders of Shop with their customers of Shop copy, counted: two inputs, then combined. */
export const combinedCount = (world: CombinedWorld): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        {
          alias: "c",
          strategy: "left",
          source: world.joined("copy", "customers"),
          on: call("=", [col("customer_id"), col("id", { join: "c" })]),
        },
      ],
      aggregations: [count],
    },
  ],
});
