import { NoviError, type ResultSet, type RunEvent, type StructuredQuery } from "@novi/core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { answersRequest, QuestionRunner } from "../../src/features/questions/runs.ts";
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

  it("asks past the cache on Refresh, and again on Retry of it, and only then", async () => {
    const runs = stubRuns();
    const runner = new QuestionRunner();
    const request = {
      kind: "question",
      questionId: "0193a000-0000-7000-8000-0000000000aa",
      revision: 1,
      query: ordersQuery(),
    } as const;
    runner.run(request);
    await settle();
    runner.retry();
    await settle();
    runner.retry(true);
    await settle();
    // What was kept is not the answer to a Refresh that failed.
    runner.retry();
    await settle();
    runner.run(request);
    await settle();
    expect(runs.map((run) => run.body)).toEqual([{}, {}, { fresh: true }, { fresh: true }, {}]);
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

  it("runs a change by itself at once, of a row of quick ones the first and the last, and none a page takes back as it opens", () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const runs = stubRuns();
    const runner = new QuestionRunner();
    const asking = (limit: number) => ({
      kind: "query" as const,
      query: { ...ordersQuery(), stages: [{ limit }] },
    });
    const limits = () =>
      runs.map(({ body }) => (body as { query: StructuredQuery }).query.stages[0]?.limit);
    runner.ask(asking(0));
    vi.advanceTimersByTime(119);
    runner.ask(null);
    vi.advanceTimersByTime(500);
    expect(limits()).toEqual([]);
    // What the page asks on its way to a change is not asked of the source.
    runner.ask(asking(9));
    runner.ask(asking(1));
    vi.advanceTimersByTime(0);
    expect(limits()).toEqual([1]);
    for (const limit of [2, 3, 4]) {
      vi.advanceTimersByTime(100);
      runner.ask(asking(limit));
    }
    expect(runs[0]?.cancelled()).toBe(true);
    vi.advanceTimersByTime(119);
    expect(limits()).toEqual([1]);
    vi.advanceTimersByTime(1);
    expect(limits()).toEqual([1, 4]);
    // Rested since: the next is a change by itself again.
    vi.advanceTimersByTime(1);
    runner.ask(asking(5));
    vi.advanceTimersByTime(0);
    expect(limits()).toEqual([1, 4, 5]);
    // Nothing that can run, a run of the person's own, and leaving each end one that waits.
    const ends = [() => runner.ask(null), () => runner.run(asking(7)), () => runner.dispose()];
    for (const end of ends) {
      runner.ask(asking(6));
      end();
      vi.advanceTimersByTime(500);
    }
    expect(limits()).toEqual([1, 4, 5, 7]);
  });

  it("runs on Retry the change that waits, not the request that failed before it, nor one taken back", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const runs = stubRuns();
    const runner = new QuestionRunner();
    const asking = (limit: number) => ({ ...ordersQuery(), stages: [{ limit }] });
    runner.ask({ kind: "query", query: asking(1) });
    await vi.advanceTimersByTimeAsync(500);
    runner.ask({ kind: "query", query: asking(2) });
    await vi.advanceTimersByTimeAsync(0);
    runs[1]?.send({ type: "error", error: { code: "query-failed", message: "Refused." } });
    await vi.advanceTimersByTimeAsync(50);
    runner.ask({ kind: "query", query: asking(3) });
    // The change waits, and the failure before it is still shown with its Retry.
    expect(runner.getSnapshot()).toMatchObject({ busy: false, run: { status: "failed" } });
    runner.retry();
    await vi.advanceTimersByTimeAsync(500);
    expect(runs.slice(2).map((run) => run.body)).toEqual([{ query: asking(3) }]);

    // The page takes a change back before it ran: what ran is all there is to try again.
    runs[2]?.send({ type: "error", error: { code: "query-failed", message: "Refused." } });
    await vi.advanceTimersByTimeAsync(0);
    runner.ask({ kind: "query", query: asking(4) });
    runner.ask(null);
    runner.retry();
    await vi.advanceTimersByTimeAsync(500);
    expect(runs.slice(3).map((run) => run.body)).toEqual([{ query: asking(3) }]);
  });

  it("asks nothing by itself after a refusal, and on Retry what the page asks now", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const runs = stubRuns();
    const runner = new QuestionRunner();
    runner.onFailure = () => true;
    runner.run({ kind: "query", query: ordersQuery(), answerKey: 1 });
    await vi.advanceTimersByTimeAsync(0);
    runs[0]?.send({ type: "error", error: { code: "not-found", message: "No such table." } });
    runs[0]?.end();
    await vi.advanceTimersByTimeAsync(0);
    // The page read again what the question reads, and asks the same of it.
    const now = { kind: "query" as const, query: ordersQuery(), answerKey: 2 };
    runner.ask(now);
    await vi.advanceTimersByTimeAsync(500);
    expect(runs).toHaveLength(1);
    runner.retry();
    await vi.advanceTimersByTimeAsync(0);
    runs[1]?.send({ type: "result", result: result("r2") });
    await vi.advanceTimersByTimeAsync(0);
    expect(answersRequest(runner.getSnapshot(), now)).toBe(true);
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
