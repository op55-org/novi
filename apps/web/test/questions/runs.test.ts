import { NoviError, type ResultSet, type RunEvent } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuestionRunner } from "../../src/features/questions/runs.ts";
import { ordersQuery } from "./fixtures.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const result = (runId: string): ResultSet => ({
  version: 1,
  runId,
  timeZone: "UTC",
  columns: [
    {
      name: "count",
      displayName: "Count",
      baseType: "integer",
      kind: "aggregation",
      role: "measure",
      encoding: "f64",
    },
  ],
  data: [[42]],
  rowCount: 1,
  truncated: false,
  durationMs: 3,
  computedAt: "2026-03-02T09:00:00.000Z",
  fromCache: false,
});

/**
 * Answers runs with streams the test controls: each request gets a writer
 * to send events through, and a record of its URL, body, and whether it
 * was cancelled.
 */
function stubRuns() {
  const runs: {
    url: string;
    body: unknown;
    send: (event: RunEvent) => void;
    end: () => void;
    cancelled: () => boolean;
  }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          cancelled = true;
        },
      });
      init.signal?.addEventListener("abort", () => {
        cancelled = true;
      });
      const encoder = new TextEncoder();
      runs.push({
        url: input,
        body: JSON.parse(String(init.body)),
        send: (event) => {
          // A stream the client let go of takes nothing more.
          if (!cancelled) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        },
        end: () => controller.close(),
        cancelled: () => cancelled,
      });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
    }),
  );
  return runs;
}

const settle = () => new Promise((done) => setTimeout(done, 10));

describe("running a question", () => {
  it("streams a run to its result, outside React state, one run object per change", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    const seen: unknown[] = [];
    runner.subscribe(() => seen.push(runner.getSnapshot().run));
    runner.run({ kind: "query", query: ordersQuery() });
    expect(runner.getSnapshot()).toMatchObject({ busy: true, run: { status: "running" } });
    await settle();
    expect(runs[0]?.url).toBe("/api/v1/queries/run");
    expect(runs[0]?.body).toEqual({ query: ordersQuery() });
    runs[0]?.send({ type: "started", runId: "r1" });
    runs[0]?.send({ type: "heartbeat" });
    runs[0]?.send({ type: "result", result: result("r1") });
    runs[0]?.end();
    await settle();
    const done = runner.getSnapshot();
    expect(done).toMatchObject({ busy: false, run: { status: "done" }, phase: null });
    expect(done.result?.runId).toBe("r1");
    expect(done.finishedAt).not.toBeNull();
    // The same run object is kept until the run changes.
    expect(runner.getSnapshot().run).toBe(done.run);
  });

  it("says whether a run waits for other questions or is being worked on", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    expect(runner.getSnapshot().phase).toBeNull();
    runs[0]?.send({ type: "started", runId: "r1" });
    runs[0]?.send({ type: "heartbeat", state: "waiting" });
    await settle();
    expect(runner.getSnapshot().phase).toBe("queued");
    runs[0]?.send({ type: "heartbeat", state: "running" });
    await settle();
    expect(runner.getSnapshot().phase).toBe("running");
    // A heartbeat that does not say leaves the phase as it was.
    runs[0]?.send({ type: "heartbeat" });
    await settle();
    expect(runner.getSnapshot().phase).toBe("running");
  });

  it("asks past the cache on Refresh, and only then", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({
      kind: "question",
      questionId: "0193a000-0000-7000-8000-0000000000aa",
      revision: 1,
      query: ordersQuery(),
    });
    await settle();
    runner.retry(true);
    await settle();
    runner.retry();
    await settle();
    expect(runs.map((run) => run.body)).toEqual([{}, { fresh: true }, {}]);
  });

  it("runs a saved question as saved, by its id", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({
      kind: "question",
      questionId: "0193a000-0000-7000-8000-0000000000aa",
      revision: 1,
      query: ordersQuery(),
    });
    await settle();
    expect(runs[0]?.url).toBe("/api/v1/questions/0193a000-0000-7000-8000-0000000000aa/run");
    expect(runs[0]?.body).toEqual({});
  });

  it("cancels the run before when a new one starts, keeping the last result shown", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    runs[0]?.send({ type: "result", result: result("r1") });
    runs[0]?.end();
    await settle();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    expect(runs[1]?.cancelled()).toBe(true);
    const snapshot = runner.getSnapshot();
    expect(snapshot.run).toMatchObject({ status: "running", result: { runId: "r1" } });
    // A late answer to the cancelled run is not shown.
    runs[1]?.send({ type: "result", result: result("late") });
    await settle();
    expect(runner.getSnapshot().result?.runId).toBe("r1");
  });

  it("stops on Cancel: the answer before stays, marked as from before", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    runner.cancel();
    expect(runs[0]?.cancelled()).toBe(true);
    expect(runner.getSnapshot()).toMatchObject({ busy: false, cancelled: true, run: null });
    runner.retry();
    await settle();
    expect(runs).toHaveLength(2);
    expect(runner.getSnapshot()).toMatchObject({ busy: true, cancelled: false });
  });

  it("shows the server's message when a run fails, and Retry runs it again", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    runs[0]?.send({
      type: "error",
      error: { code: "query-failed", message: "The database refused the statement." },
    });
    runs[0]?.end();
    await settle();
    const run = runner.getSnapshot().run;
    expect(run?.status).toBe("failed");
    const error = run?.status === "failed" ? run.error : null;
    expect(error).toBeInstanceOf(NoviError);
    expect((error as NoviError).code).toBe("query-failed");
    expect((error as NoviError).message).toBe("The database refused the statement.");
    runner.retry();
    await settle();
    expect(runs).toHaveLength(2);
  });

  it("abandons a run when what should run changes: the answer before stays, saying what it answers", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    const first = { kind: "query" as const, query: ordersQuery() };
    runner.run(first);
    await settle();
    runs[0]?.send({ type: "result", result: result("r1") });
    runs[0]?.end();
    await settle();
    runner.run({ kind: "query", query: { ...ordersQuery(), stages: [{ limit: 5 }] } });
    await settle();
    runner.abandon();
    expect(runs[1]?.cancelled()).toBe(true);
    expect(runner.getSnapshot()).toMatchObject({
      busy: false,
      cancelled: false,
      run: { status: "done", result: { runId: "r1" } },
      answers: first,
    });
    runs[1]?.send({ type: "result", result: result("late") });
    await settle();
    expect(runner.getSnapshot().result?.runId).toBe("r1");
  });

  it("cancels what is running when the page leaves", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.run({ kind: "query", query: ordersQuery() });
    await settle();
    runner.dispose();
    expect(runs[0]?.cancelled()).toBe(true);
  });
});
