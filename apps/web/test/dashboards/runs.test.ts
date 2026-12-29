import { NoviError, type ParameterValue, type ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import type { RunStreamEvent, RunStreamOptions } from "../../src/api/index.ts";
import { cardKey, DashboardRunner, type PlannedCard } from "../../src/features/dashboards/runs.ts";
import { columnTarget, DASHBOARD_ID, parameter, questionCard, shown } from "./fixtures.ts";

const result = (value: number): ResultSet => ({
  version: 1,
  runId: `run-${value}`,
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
  data: [[value]],
  rowCount: 1,
  truncated: false,
  durationMs: 3,
  computedAt: "2026-03-02T09:00:00.000Z",
  fromCache: false,
});

interface Stream {
  url: string;
  body: { cardIds?: string[]; parameters?: unknown; fresh?: boolean; draft?: unknown };
  send: (event: RunStreamEvent) => void;
  /** Ends the stream as the server does after its last event. */
  end: () => void;
  /** Fails the request, as when the server cannot be reached. */
  fail: (error: unknown) => void;
  aborted: () => boolean;
}

/** A runner over streams the test answers, one record per stream asked for. */
function runner(nearBatch = 2, onGone?: (id: string) => void) {
  const streams: Stream[] = [];
  const stream = (url: string, body: unknown, options: RunStreamOptions) =>
    new Promise<void>((resolve, reject) => {
      options.signal?.addEventListener("abort", () =>
        reject(new DOMException("The run was cancelled.", "AbortError")),
      );
      streams.push({
        url,
        body: body as Stream["body"],
        send: (event) => options.onEvent(event),
        end: resolve,
        fail: reject,
        aborted: () => options.signal?.aborted === true,
      });
    });
  const runs = new DashboardRunner(DASHBOARD_ID, {
    stream,
    nearBatch,
    ...(onGone === undefined ? {} : { onGone }),
  });
  return { runs, streams };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

/** A saved card of one question, wired to a text filter per entry, each with its value now. */
function card(id: string, wired: { id: string; value: ParameterValue }[] = []): PlannedCard {
  const saved = questionCard(
    shown("Orders"),
    { x: 0, y: 0, w: 6, h: 4 },
    {
      id,
      questionId: "q1",
      wiring: wired.map((each) => ({ parameterId: each.id, target: columnTarget("status") })),
    },
  );
  if (saved.kind !== "question") throw new Error("Not a question card.");
  return {
    id,
    key: cardKey({
      route: { kind: "card" },
      card: saved,
      parameters: wired.map((each) => parameter(each.id, "text", { id: each.id })),
      values: Object.fromEntries(wired.map((each) => [each.id, each.value])),
    }),
    route: { kind: "card" },
  };
}

/** Answers every card of a stream and ends it. */
function answerAll(stream: Stream | undefined, value = 1) {
  if (!stream) throw new Error("No stream was asked for.");
  for (const id of stream.body.cardIds ?? []) {
    stream.send({ type: "result", key: id, result: result(value) });
  }
  stream.send({ type: "done" });
  stream.end();
}

describe("running a dashboard's cards", () => {
  it("lets go of a card's answer once its next window is refused, and asks for nothing again until told to", async () => {
    const gone: string[] = [];
    const { runs, streams } = runner(2, (id) => gone.push(id));
    const refusal = new NoviError("forbidden", "No.");
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    // Nothing is shown yet: there is nothing to take away.
    runs.failedRead("a", refusal);
    expect(runs.snapshot("a").run).toEqual({ status: "running" });
    answerAll(streams[0]);
    await settle();
    runs.failedRead("a", refusal);
    expect(runs.snapshot("a").run).toEqual({ status: "failed", error: refusal });
    expect(runs.snapshot("b").run?.status).toBe("done");
    expect(gone).toEqual(["a"]);
    await settle();
    expect(streams).toHaveLength(1);
    runs.retry("a");
    await settle();
    expect(streams[1]?.body.cardIds).toEqual(["a"]);

    // A refusal that comes while the card is run again leaves what to show to that run, which
    // is asked for once more where it is let go.
    answerAll(streams[1]);
    await settle();
    runs.refreshCard("a");
    await settle();
    runs.failedRead("a", refusal);
    expect(runs.snapshot("a").run).toEqual({ status: "running" });
    runs.dispose();
    runs.plan([card("a")], {});
    await settle();
    expect(streams).toHaveLength(4);
    answerAll(streams[3], 2);
    expect(runs.snapshot("a").run?.status).toBe("done");

    // An answer the page asks no more is not the refused one's to take away.
    runs.plan([{ ...card("a"), key: "another" }], {});
    runs.failedRead("a", refusal);
    expect(runs.snapshot("a").run?.status).toBe("done");
  });

  it("asks for the cards in view first in one stream, then those near in batches, never those far", async () => {
    const { runs, streams } = runner(2);
    runs.plan([card("a"), card("b"), card("c"), card("d"), card("e"), card("f")], {});
    await settle();
    expect(streams).toHaveLength(0);
    // Reports of one moment make one batch: the cards in view, whatever order they came in.
    runs.setVisibility("c", "near");
    runs.setVisibility("d", "near");
    runs.setVisibility("e", "near");
    runs.setVisibility("f", "far");
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    expect(streams).toHaveLength(1);
    expect(streams[0]?.url).toBe(`/api/v1/dashboards/${DASHBOARD_ID}/run`);
    expect(streams[0]?.body.cardIds).toEqual(["a", "b"]);
    expect(runs.busy).toBe(true);

    answerAll(streams[0]);
    await settle();
    expect(streams[1]?.body.cardIds).toEqual(["c", "d"]);
    answerAll(streams[1]);
    await settle();
    expect(streams[2]?.body.cardIds).toEqual(["e"]);
    answerAll(streams[2]);
    await settle();
    expect(streams).toHaveLength(3);
    expect(runs.busy).toBe(false);
    expect(runs.snapshot("a").run).toMatchObject({ status: "done", result: { rowCount: 1 } });
    expect(runs.snapshot("f").run).toBeNull();
  });

  it("waits for every report of one moment, even ones in separate callbacks, before choosing a batch", async () => {
    const { runs, streams } = runner(2);
    runs.plan([card("a"), card("b"), card("c")], {});
    // The observer of what is near reports first; the one of what is in view, in its own callback.
    runs.setVisibility("b", "near");
    runs.setVisibility("c", "near");
    queueMicrotask(() => runs.setVisibility("a", "visible"));
    await settle();
    expect(streams[0]?.body.cardIds).toEqual(["a"]);
  });

  it("does not ask again for a card scrolled out of view and back", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a")], {});
    runs.setVisibility("a", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    runs.setVisibility("a", "far");
    runs.setVisibility("a", "visible");
    await settle();
    expect(streams).toHaveLength(1);
  });

  it("asks again only for the cards a filter is wired to", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a", [{ id: "status", value: null }]), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();

    runs.plan([card("a", [{ id: "status", value: "Paid" }]), card("b")], { status: "Paid" });
    await settle();
    expect(streams).toHaveLength(2);
    expect(streams[1]?.body).toEqual({ cardIds: ["a"], parameters: { status: "Paid" } });
    // The answer shown stays while the next one comes.
    expect(runs.snapshot("a").run).toMatchObject({ status: "running", result: { rowCount: 1 } });
    expect(runs.snapshot("b").run).toMatchObject({ status: "done" });
  });

  it("cancels a stream a change made stale, and asks again with the latest values", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a", [{ id: "status", value: "Paid" }])], { status: "Paid" });
    runs.setVisibility("a", "visible");
    await settle();
    expect(streams).toHaveLength(1);

    runs.plan([card("a", [{ id: "status", value: "Shipped" }])], { status: "Shipped" });
    await settle();
    expect(streams[0]?.aborted()).toBe(true);
    expect(streams).toHaveLength(2);
    expect(streams[1]?.body.parameters).toEqual({ status: "Shipped" });

    // A late answer for the stale stream is not shown.
    streams[0]?.send({ type: "result", key: "a", result: result(7) });
    answerAll(streams[1], 3);
    await settle();
    expect(runs.snapshot("a").run).toMatchObject({ status: "done", result: { runId: "run-3" } });
  });

  it("says a card is busy only while it is asked for: one a cancelled stream will not ask again now shows its answer", async () => {
    const { runs, streams } = runner();
    runs.plan(
      [card("a", [{ id: "status", value: null }]), card("b", [{ id: "status", value: null }])],
      {},
    );
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    runs.refresh();
    await settle();
    expect(runs.snapshot("b").run).toMatchObject({ status: "running" });
    expect(runs.snapshot("b").startedAt).not.toBeNull();

    // B is scrolled far away; then a filter changes: the stream is cancelled, and only A is asked again.
    runs.setVisibility("b", "far");
    runs.plan(
      [card("a", [{ id: "status", value: "Paid" }]), card("b", [{ id: "status", value: "Paid" }])],
      { status: "Paid" },
    );
    await settle();
    expect(streams[1]?.aborted()).toBe(true);
    expect(streams[2]?.body.cardIds).toEqual(["a"]);
    expect(runs.snapshot("a").run).toMatchObject({ status: "running" });
    expect(runs.snapshot("b").run).toMatchObject({ status: "done", result: { rowCount: 1 } });
    expect(runs.snapshot("b").startedAt).toBeNull();

    // Coming near again, it is asked for.
    runs.setVisibility("b", "near");
    answerAll(streams[2]);
    await settle();
    expect(streams[3]?.body.cardIds).toEqual(["b"]);
  });

  it("keeps a stream whose cards are still current when another card changes", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b", [{ id: "status", value: null }])], {});
    runs.setVisibility("a", "visible");
    await settle();
    expect(streams[0]?.body.cardIds).toEqual(["a"]);
    runs.setVisibility("b", "far");
    runs.plan([card("a"), card("b", [{ id: "status", value: "Paid" }])], { status: "Paid" });
    await settle();
    expect(streams[0]?.aborted()).toBe(false);
    expect(streams).toHaveLength(1);
  });

  it("refreshes past the cache: cards in view now, the others when they come near", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    runs.setVisibility("b", "far");
    await settle();

    runs.refresh();
    await settle();
    expect(streams[1]?.body).toEqual({ cardIds: ["a"], parameters: {}, fresh: true });
    answerAll(streams[1]);
    await settle();
    runs.setVisibility("b", "near");
    await settle();
    expect(streams[2]?.body).toEqual({ cardIds: ["b"], parameters: {}, fresh: true });
  });

  it("refreshes past the cache a card not answered yet: far away, or let go as it was asked for", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    await settle();
    expect(streams[0]?.body).toEqual({ cardIds: ["a"], parameters: {} });
    runs.refresh();
    await settle();
    expect(streams[0]?.aborted()).toBe(true);
    expect(streams[1]?.body).toEqual({ cardIds: ["a"], parameters: {}, fresh: true });
    answerAll(streams[1]);
    await settle();
    runs.setVisibility("b", "near");
    await settle();
    expect(streams[2]?.body).toEqual({ cardIds: ["b"], parameters: {}, fresh: true });
    answerAll(streams[2]);
    await settle();
    // Once answered since, a change is asked as any.
    runs.plan([card("a"), card("b", [{ id: "status", value: "Paid" }])], { status: "Paid" });
    await settle();
    expect(streams[3]?.body).toEqual({ cardIds: ["b"], parameters: { status: "Paid" } });
  });

  it("is refreshing until the cards it asked for have come to something, and for no other run", async () => {
    const { runs, streams } = runner();
    const said: boolean[] = [];
    runs.subscribeBusy(() => {
      if (said.at(-1) !== runs.refreshing) said.push(runs.refreshing);
    });
    runs.plan([card("a"), card("b"), card("c"), card("d")], {});
    for (const id of ["a", "b", "c"]) runs.setVisibility(id, "visible");
    await settle();
    // One card's answer is there; the others of the first load still run.
    streams[0]?.send({ type: "result", key: "a", result: result(1) });
    expect([runs.busy, runs.refreshing]).toEqual([true, false]);
    runs.refresh();
    // At once, before the runs it asks for are sent.
    expect(runs.refreshing).toBe(true);
    await settle();
    expect(streams[1]?.body).toMatchObject({ cardIds: ["a", "b", "c"], fresh: true });
    streams[1]?.send({ type: "result", key: "a", result: result(2) });
    const error = { code: "query-failed", message: "The database refused the query." } as const;
    streams[1]?.send({ type: "error", key: "b", error });
    expect(runs.refreshing).toBe(true);
    // The last of them leaves the plan, as another tab is opened.
    runs.plan([card("a"), card("b"), card("d")], {});
    expect(runs.refreshing).toBe(false);
    await settle();
    // Far away as it was pressed, this one is asked past the cache, and not waited for.
    runs.setVisibility("d", "near");
    await settle();
    expect(streams[2]?.body).toMatchObject({ cardIds: ["d"], fresh: true });
    expect([runs.busy, runs.refreshing]).toEqual([true, false]);
    expect(said).toEqual([false, true, false]);
  });

  it("still refreshes a card whose stream another card's change ended", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    runs.refresh();
    await settle();
    streams[1]?.send({ type: "result", key: "b", result: result(2) });
    runs.refreshCard("b");
    runs.plan([card("a", [{ id: "status", value: "Paid" }]), card("b")], { status: "Paid" });
    await settle();
    expect(streams[1]?.aborted()).toBe(true);
    expect(streams[2]?.body).toMatchObject({ cardIds: ["a", "b"], fresh: true });
    // Broken off again, by a change of the first alone: the second is owed its Refresh still.
    runs.plan([card("a", [{ id: "status", value: "Sent" }]), card("b")], { status: "Sent" });
    await settle();
    expect(streams[3]?.body).toMatchObject({ cardIds: ["a", "b"], fresh: true });
  });

  it("refreshes one card past the cache", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    runs.refreshCard("b");
    await settle();
    expect(streams[1]?.body).toEqual({ cardIds: ["b"], parameters: {}, fresh: true });
  });

  it("asks past the cache again on Retry of a refresh that failed", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a")], {});
    runs.setVisibility("a", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    const fails = async (stream: (typeof streams)[number] | undefined) => {
      const error = { code: "query-failed", message: "The database refused the query." } as const;
      stream?.send({ type: "error", key: "a", error });
      stream?.send({ type: "done" });
      stream?.end();
      await settle();
    };
    runs.refresh();
    await settle();
    await fails(streams[1]);
    runs.retry("a");
    await settle();
    await fails(streams[2]);
    runs.retryFailed();
    await settle();
    expect(streams.map((stream) => stream.body.fresh)).toEqual([undefined, true, true, true]);
  });

  it("shows a card's own error, and asks again on Retry", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    const stream = streams[0];
    stream?.send({ type: "result", key: "a", result: result(1) });
    stream?.send({
      type: "error",
      key: "b",
      error: { code: "query-failed", message: "The database refused the query." },
    });
    stream?.send({ type: "done" });
    stream?.end();
    await settle();
    expect(runs.snapshot("a").run?.status).toBe("done");
    const failed = runs.snapshot("b").run;
    expect(failed?.status).toBe("failed");
    expect(failed?.status === "failed" ? String(failed.error) : "").toContain("refused");

    runs.retry("b");
    await settle();
    expect(streams[1]?.body.cardIds).toEqual(["b"]);
  });

  it("says which cards wait their turn and which run", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    streams[0]?.send({ type: "heartbeat", waiting: ["b"] });
    expect(runs.snapshot("a").phase).toBe("running");
    expect(runs.snapshot("b").phase).toBe("queued");
  });

  it("fails what a stream ended without answering, and every card on an error for the whole stream", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    await settle();
    streams[0]?.send({ type: "done" });
    streams[0]?.end();
    await settle();
    expect(runs.snapshot("a").run?.status).toBe("failed");

    runs.setVisibility("b", "visible");
    await settle();
    streams[1]?.send({
      type: "error",
      error: { code: "forbidden", message: "You may not see this dashboard." },
    });
    streams[1]?.end();
    await settle();
    expect(runs.snapshot("b").run?.status).toBe("failed");
  });

  it("says when every card failed for one reason, and asks again for those that failed", async () => {
    const { runs, streams } = runner();
    const seen: unknown[] = [];
    runs.subscribeShared(() => seen.push(runs.sharedFailure));
    runs.plan([card("a"), card("b"), card("c")], {});
    for (const id of ["a", "b", "c"]) runs.setVisibility(id, "visible");
    await settle();
    const unreachable = { code: "unavailable", message: "Novi's server could not be reached." };
    streams[0]?.send({ type: "error", error: unreachable });
    streams[0]?.end();
    await settle();
    expect(String(runs.sharedFailure?.error)).toContain("could not be reached");
    // Told once, not once per card.
    expect(seen).toHaveLength(1);

    runs.retryFailed();
    await settle();
    expect(streams[1]?.body.cardIds).toEqual(["a", "b", "c"]);
    expect(runs.sharedFailure).toBeNull();

    // A card with an answer: each failure is its card's own again.
    streams[1]?.send({ type: "result", key: "a", result: result(1) });
    streams[1]?.send({ type: "error", error: unreachable });
    streams[1]?.end();
    await settle();
    expect(runs.snapshot("b").run?.status).toBe("failed");
    expect(runs.sharedFailure).toBeNull();
  });

  it("says once only what failed with its stream, not cards that failed for themselves in the same words", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    const down = { code: "unavailable", message: "The data source could not be reached." };
    streams[0]?.send({ type: "error", key: "a", error: down });
    streams[0]?.send({ type: "error", key: "b", error: down });
    streams[0]?.send({ type: "done" });
    streams[0]?.end();
    await settle();
    expect(runs.snapshot("a").run?.status).toBe("failed");
    expect(runs.snapshot("a").failedWithStream).toBe(false);
    expect(runs.sharedFailure).toBeNull();

    // A stream that ends before it answers its cards failed as a whole.
    runs.retryFailed();
    await settle();
    streams[1]?.end();
    await settle();
    expect(runs.snapshot("b").failedWithStream).toBe(true);
    expect(String(runs.sharedFailure?.error)).toContain("ended the run without an answer");

    // So did one whose request never answered.
    runs.retryFailed();
    await settle();
    streams[2]?.fail(new NoviError("unavailable", "Novi's server could not be reached."));
    await settle();
    expect(String(runs.sharedFailure?.error)).toContain("could not be reached");
  });

  it("does not share a refusal, which is card by card", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    streams[0]?.send({
      type: "error",
      error: { code: "forbidden", message: "You may not see this data." },
    });
    streams[0]?.end();
    await settle();
    expect(runs.snapshot("a").run?.status).toBe("failed");
    expect(runs.sharedFailure).toBeNull();
  });

  it("asks for the cards of a draft in one stream of the dashboard's run, carrying the draft", async () => {
    const { runs, streams } = runner();
    const query = {
      type: "structured" as const,
      version: 1 as const,
      datasourceId: "0193b000-0000-7000-8000-0000000000d1",
      source: { type: "table" as const, schema: null, table: "orders" },
      stages: [{}],
    };
    const wiring = [{ parameterId: "status", target: columnTarget("status") }];
    const filters = [parameter("Status", "text", { id: "status" })];
    const drafted: PlannedCard[] = [
      {
        id: "new",
        key: "q1",
        route: { kind: "draft", card: { id: "new", questionId: "q1", wiring } },
      },
      {
        id: "owned",
        key: "owned-1",
        route: { kind: "draft", card: { id: "owned", questionId: "q2", query, wiring } },
      },
    ];
    runs.plan(drafted, { status: "Paid" }, [], filters);
    runs.setVisibility("new", "visible");
    runs.setVisibility("owned", "visible");
    await settle();
    expect(streams).toHaveLength(1);
    expect(streams[0]?.url).toBe(`/api/v1/dashboards/${DASHBOARD_ID}/run`);
    expect(streams[0]?.body).toEqual({
      cardIds: ["new", "owned"],
      parameters: { status: "Paid" },
      draft: {
        parameters: filters,
        cards: [
          { id: "new", questionId: "q1", wiring },
          { id: "owned", questionId: "q2", query, wiring },
        ],
      },
    });
    streams[0]?.send({ type: "result", key: "new", result: result(4) });
    streams[0]?.send({
      type: "error",
      key: "owned",
      error: {
        code: "forbidden",
        message: "You may not filter this card by “Status”.",
        details: { parameterId: "status" },
      },
    });
    streams[0]?.send({ type: "done" });
    streams[0]?.end();
    await settle();
    expect(runs.snapshot("new").run?.status).toBe("done");
    expect(runs.snapshot("owned").run?.status).toBe("failed");
  });

  it("never mixes cards as saved and cards of a draft in one stream", async () => {
    const { runs, streams } = runner();
    const drafted: PlannedCard = {
      id: "new",
      key: "q1",
      route: { kind: "draft", card: { id: "new", questionId: "q1", wiring: [] } },
    };
    runs.plan([card("a"), drafted], {});
    runs.setVisibility("a", "visible");
    runs.setVisibility("new", "visible");
    await settle();
    expect(streams).toHaveLength(1);
    expect(streams[0]?.body.cardIds).toEqual(["a"]);
    expect(streams[0]?.body).not.toHaveProperty("draft");
    answerAll(streams[0]);
    await settle();
    expect(streams).toHaveLength(2);
    expect(streams[1]?.body.cardIds).toEqual(["new"]);
    expect(streams[1]?.body).toHaveProperty("draft");
  });

  it("does not take a refused wire for a card gone from sight", async () => {
    const gone: string[] = [];
    const streams: Stream[] = [];
    const runs = new DashboardRunner(DASHBOARD_ID, {
      onGone: (id) => gone.push(id),
      stream: (url, body, options) =>
        new Promise<void>((resolve) => {
          streams.push({
            url,
            body: body as Stream["body"],
            send: (event) => options.onEvent(event),
            end: resolve,
            fail: () => undefined,
            aborted: () => options.signal?.aborted === true,
          });
        }),
    });
    const drafted = (id: string): PlannedCard => ({
      id,
      key: id,
      route: { kind: "draft", card: { id, questionId: "q1", wiring: [] } },
    });
    runs.plan([drafted("wired"), drafted("hidden")], {});
    runs.setVisibility("wired", "visible");
    runs.setVisibility("hidden", "visible");
    await settle();
    streams[0]?.send({
      type: "error",
      key: "wired",
      error: { code: "forbidden", message: "No.", details: { parameterId: "status" } },
    });
    streams[0]?.send({
      type: "error",
      key: "hidden",
      error: { code: "forbidden", message: "No." },
    });
    expect(gone).toEqual(["hidden"]);
  });

  it("says an answer for another revision of the card's question is out of date, and tells the page", async () => {
    const told: string[] = [];
    const streams: Stream[] = [];
    const runs = new DashboardRunner(DASHBOARD_ID, {
      stream: (url, body, options) =>
        new Promise<void>((resolve, reject) => {
          options.signal?.addEventListener("abort", () =>
            reject(new DOMException("The run was cancelled.", "AbortError")),
          );
          streams.push({
            url,
            body: body as Stream["body"],
            send: (event) => options.onEvent(event),
            end: resolve,
            fail: reject,
            aborted: () => options.signal?.aborted === true,
          });
        }),
      onOtherRevision: (id) => told.push(id),
    });
    const planned = { ...card("a"), revision: 1 };
    runs.plan([planned], {});
    runs.setVisibility("a", "visible");
    await settle();
    streams[0]?.send({ type: "result", key: "a", result: result(1), revision: 2 });
    expect(runs.snapshot("a")).toMatchObject({ run: { status: "done" }, outOfDate: true });
    expect(told).toEqual(["a"]);

    // Read again, the card's key and revision change, and it runs for the revision it shows.
    runs.plan([{ ...planned, key: `${planned.key}+2`, revision: 2 }], {});
    await settle();
    streams[1]?.send({ type: "result", key: "a", result: result(2), revision: 2 });
    expect(runs.snapshot("a")).toMatchObject({ run: { status: "done" }, outOfDate: false });
    expect(told).toEqual(["a"]);
  });

  it("never asks for a card that left the plan, though a refresh makes its answer stale", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a", [{ id: "required", value: "Paid" }]), card("b")], {
      required: "Paid",
    });
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[0]);
    await settle();
    // The required filter is cleared: a no longer runs; its card, still on screen, asks for a value.
    runs.subscribe("a", () => {});
    runs.plan([card("b")], {}, ["a", "b"]);
    runs.refresh();
    await settle();
    expect(streams[1]?.body.cardIds).toEqual(["b"]);
    answerAll(streams[1]);
    await settle();
    expect(streams).toHaveLength(2);
  });

  it("ends a stream that serves only cards that left the plan, and runs the planned ones", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {}, ["a", "b", "c"]);
    runs.setVisibility("a", "visible");
    runs.setVisibility("b", "visible");
    await settle();
    expect(streams[0]?.body.cardIds).toEqual(["a", "b"]);
    // Another tab is shown before they answer.
    runs.plan([card("c")], {}, ["a", "b", "c"]);
    runs.setVisibility("c", "visible");
    await settle();
    expect(streams[0]?.aborted()).toBe(true);
    expect(streams[1]?.body.cardIds).toEqual(["c"]);
    expect(runs.snapshot("a").run).toBeNull();
  });

  it("shows a tab's kept answers when it comes back, without a run", async () => {
    const { runs, streams } = runner();
    const all = ["a", "b"];
    runs.plan([card("a")], {}, all);
    runs.setVisibility("a", "visible");
    await settle();
    answerAll(streams[0], 7);
    await settle();
    runs.plan([card("b")], {}, all);
    runs.setVisibility("b", "visible");
    await settle();
    answerAll(streams[1], 8);
    await settle();
    runs.plan([card("a")], {}, all);
    await settle();
    expect(streams).toHaveLength(2);
    expect(runs.snapshot("a").run).toMatchObject({ status: "done" });
  });

  it("cancels what runs when the page goes, and asks again if it comes back", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a")], {});
    runs.setVisibility("a", "visible");
    await settle();
    runs.dispose();
    await settle();
    expect(streams[0]?.aborted()).toBe(true);
    expect(runs.busy).toBe(false);
    runs.plan([card("a")], {});
    await settle();
    expect(streams).toHaveLength(2);
    // Nothing asked for in the moment the page goes is sent after it has gone.
    runs.retry("a");
    runs.dispose();
    await settle();
    expect(streams).toHaveLength(2);
  });

  it("asks for every card again where a dashboard is to be made now, dropping what it asked before", async () => {
    const { runs, streams } = runner();
    const [here, there] = ["0193b000-0000-7000-8000-0000000c0001", DASHBOARD_ID];
    runs.retarget({ collectionId: here });
    runs.plan([card("a"), card("b")], {});
    runs.setVisibility("a", "visible");
    await settle();
    expect(streams[0]?.url).toBe(`/api/v1/collections/${here}/dashboard-run`);
    answerAll(streams[0], 1);
    await settle();
    runs.setVisibility("b", "visible");
    await settle();
    // One answered and one on its way: both are asked for again there, and not past the cache.
    runs.retarget({ collectionId: there });
    await settle();
    expect(streams[1]?.aborted()).toBe(true);
    expect(streams[2]).toMatchObject({
      url: `/api/v1/collections/${there}/dashboard-run`,
      body: { cardIds: ["a", "b"] },
    });
    expect(streams[2]?.body.fresh).toBeUndefined();
    streams[1]?.send({ type: "result", key: "b", result: result(9) });
    answerAll(streams[2], 2);
    await settle();
    expect(runs.snapshot("b").run).toMatchObject({ status: "done", result: { data: [[2]] } });
    // The same place again asks for nothing.
    runs.retarget({ collectionId: there });
    await settle();
    expect(streams).toHaveLength(3);
  });

  it("tells each card's reader once per change about that card", async () => {
    const { runs, streams } = runner();
    runs.plan([card("a"), card("b")], {});
    await settle();
    let heardA = 0;
    let heardB = 0;
    runs.subscribe("a", () => heardA++);
    runs.subscribe("b", () => heardB++);
    runs.setVisibility("a", "visible");
    await settle();
    expect(heardA).toBe(1);
    answerAll(streams[0]);
    await settle();
    expect(heardA).toBe(2);
    expect(heardB).toBe(0);
  });
});
