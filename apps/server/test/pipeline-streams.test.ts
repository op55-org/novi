import {
  dashboardRoutes,
  type NoviError,
  newId,
  questionRoutes,
  ResultAssembler,
  type RunEvent,
  resultRows,
  runEventSchema,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataSources, queryExecutions } from "../src/db/schema.ts";
import { ResultMemory } from "../src/pipeline/memory.ts";
import { PIECE_BYTES, QUEUE_BYTES } from "../src/pipeline/stream.ts";
import {
  buildSampleWorld,
  rawRequest,
  rawRunEvents,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

/**
 * How runs reach their clients: identical statements shared across
 * requests, writing that waits for the client, results in pieces, the
 * server's bound on results held, heartbeats that say what a run waits
 * for, and runs that skip the cache.
 */

/** Each output row costs SQLite millions of steps, so it runs for minutes unless stopped. */
const ENDLESS =
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c WHERE x % 5000000 = 0";
/** A few seconds of work for SQLite, returning one row: longer than twenty requests take to arrive. */
const SECONDS = (n: number) =>
  `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 30000000) SELECT count(*) + ${n} AS n FROM c`;

/** Every order with a hundred characters of text of its own: about 1.3 MB as sent. */
const WIDE = "SELECT id, id || replace(hex(zeroblob(100)), '00', 'x') AS text FROM orders";

async function waitFor(check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A stream's events read by hand, as they come, until `until` says stop. */
async function readUntil(
  response: Response,
  until: (events: RunEvent[]) => boolean,
): Promise<{ events: RunEvent[]; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: RunEvent[] = [];
  let buffer = "";
  while (!until(events)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      events.push(runEventSchema.parse(JSON.parse(buffer.slice(0, newline))));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  return { events, reader };
}

describe("identical statements, with one place per person", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld({
      runLimits: { perUser: 1, queueWaitMs: 300, heartbeatMs: 50, maxWaiters: 25 },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  it("run once for twenty runs sent at once, none waiting for a place", {
    timeout: 60_000,
  }, async () => {
    let executions = 0;
    let counting = true;
    world.server.services.pipeline.hooks.add("afterExecute", (view) => {
      if (counting && !view.cacheHit) executions++;
      return undefined;
    });
    try {
      const query = world.native(SECONDS(1));
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          runEvents(world.clients.analyst, runRoutes.adHoc, { body: { query } }),
        ),
      );
      const outcomes = results.map(
        (events) => events.find((event) => event.type === "result" || event.type === "error")?.type,
      );
      expect(outcomes).toEqual(Array.from({ length: 20 }, () => "result"));
      expect(executions).toBe(1);
    } finally {
      counting = false;
    }
  });

  it("let each waiter leave on its own, and cancel the statement when the last leaves", async () => {
    const pipeline = world.server.services.pipeline;
    const query = world.native(`${ENDLESS} AND x > 2`);
    const first = await rawRequest(world.server, world.clients.analyst, runRoutes.adHoc, {
      body: { query },
    });
    const one = await readUntil(first, (events) => events.length > 0);
    await waitFor(() => pipeline.executions.size === 1);
    const second = await rawRequest(world.server, world.clients.admin, runRoutes.adHoc, {
      body: { query },
    });
    const two = await readUntil(second, (events) => events.length > 0);
    await waitFor(() => pipeline.executions.waiters === 2);
    await one.reader.cancel();
    // The admin still waits on it: the statement goes on.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pipeline.executions.size).toBe(1);
    expect(pipeline.gate.running(`source:${world.ids.source}`)).toBe(1);
    await two.reader.cancel();
    await waitFor(() => pipeline.executions.size === 0);
    await waitFor(() => pipeline.gate.running(`source:${world.ids.source}`) === 0, 30_000);
  });

  it("refuse waiters past the bound on one execution", async () => {
    const pipeline = world.server.services.pipeline;
    const query = world.native(`${ENDLESS} AND x > 3`);
    const open: ReadableStreamDefaultReader<Uint8Array>[] = [];
    for (let i = 0; i < 25; i++) {
      const response = await rawRequest(world.server, world.clients.analyst, runRoutes.adHoc, {
        body: { query },
      });
      open.push((await readUntil(response, (events) => events.length > 0)).reader);
    }
    await waitFor(() => pipeline.executions.size === 1);
    const error = await runError(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    expect(error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/waiting for this same query/),
    });
    for (const reader of open) await reader.cancel();
    await waitFor(() => pipeline.executions.size === 0);
  });

  it("say in heartbeats whether a run waits for a place or runs", async () => {
    const pipeline = world.server.services.pipeline;
    await waitFor(() => pipeline.gate.running(`source:${world.ids.source}`) === 0, 30_000);
    const holding = await rawRequest(world.server, world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.native(`${ENDLESS} AND x > 4`) },
    });
    const held = await readUntil(holding, (events) =>
      events.some((event) => event.type === "heartbeat"),
    );
    expect(held.events.find((event) => event.type === "heartbeat")).toEqual({
      type: "heartbeat",
      state: "running",
    });
    // The analyst's one place is taken: their next run waits, and says so.
    const waiting = await runEvents(world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.native(`${ENDLESS} AND x > 5`) },
    });
    expect(waiting.filter((event) => event.type === "heartbeat")).toContainEqual({
      type: "heartbeat",
      state: "waiting",
    });
    expect(waiting.find((event) => event.type === "error")).toMatchObject({
      error: { code: "rate-limited" },
    });
    await held.reader.cancel();
  });
});

describe("a client that does not read", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld({ runLimits: { stallMs: 500, heartbeatMs: 50 } });
  }, 120_000);
  afterAll(() => world?.stop());

  it("has its runs cancelled, and every result it held given back", async () => {
    const pipeline = world.server.services.pipeline;
    // Twelve cards whose results are each larger than a stream queues.
    const wide = await world.clients.admin.ok(questionRoutes.create, {
      body: { name: "Wide orders", collectionId: world.ids.shared, query: world.native(WIDE) },
    });
    const dashboard = await world.clients.admin.ok(dashboardRoutes.create, {
      body: { name: "Many orders", collectionId: world.ids.shared },
    });
    const cards = Array.from({ length: 12 }, (_, i) => ({
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId: wide.id,
      x: 0,
      y: i * 4,
      w: 4,
      h: 4,
      wiring: [],
    }));
    await world.clients.admin.ok(dashboardRoutes.save, {
      params: { id: dashboard.id },
      body: {
        revision: dashboard.revision,
        name: "Many orders",
        description: null,
        parameters: [],
        tabs: [],
        cards,
      },
    });
    const response = await rawRequest(world.server, world.clients.viewer, runRoutes.dashboard, {
      params: { id: dashboard.id },
      body: { cardIds: cards.map((card) => card.id) },
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    // Nothing more is read. Within the stall limit the work stops and lets go.
    await waitFor(() => pipeline.memory.held === 0 && pipeline.executions.size === 0, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const recorded = await world.server.services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.dashboardId, dashboard.id));
    // The cards not yet begun were never run.
    expect(recorded.length).toBeLessThan(12);
    await reader.cancel().catch(() => undefined);
  });

  it("is written a large result in pieces, each a line of its own", async () => {
    const events = await rawRunEvents(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.plainOrders },
      body: {},
    });
    const pieces = events.filter((event) => event.type === "result-values");
    expect(pieces.length).toBeGreaterThan(4);
    for (const piece of pieces) {
      expect(JSON.stringify(piece).length).toBeLessThan(2 * PIECE_BYTES);
    }
    const last = events.at(-1);
    expect(last?.type === "result" ? last.result.data : null).toEqual([]);
    const assembler = new ResultAssembler();
    let assembled = null;
    for (const event of events) assembled = assembler.add(event) ?? assembled;
    const whole = await runResult(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.plainOrders },
      body: {},
    });
    expect(assembled === null ? null : resultRows(assembled)).toEqual(resultRows(whole));
    expect(whole.rowCount).toBe(2000);
    expect(QUEUE_BYTES).toBeGreaterThan(PIECE_BYTES);
  });
});

describe("the bound on results the server holds", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld({
      runLimits: {
        maxResultBytes: 400_000,
        heldResultBytes: 400_000,
        queueWaitMs: 300,
        stallMs: 10_000,
      },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  it("admits a run only when its worst case fits", async () => {
    const pipeline = world.server.services.pipeline;
    // A result larger than the stream queues: it is held until the client reads it.
    const response = await rawRequest(world.server, world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.native(WIDE) },
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await waitFor(() => pipeline.memory.held > 0);
    const error = await runError(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/holding other large results/),
    });
    // Once the first result is read, there is room again.
    while (!(await reader.read()).done) {
      // Read everything.
    }
    await waitFor(() => pipeline.memory.held === 0);
    const after = await runResult(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(after.rowCount).toBe(5);
  });

  it("waits in order, and gives back what a result does not use", async () => {
    const memory = new ResultMemory(100, 1_000);
    const signal = new AbortController().signal;
    const first = await memory.reserve("ada", 80, signal);
    let second = false;
    const waiting = memory.reserve("bo", 80, signal).then((hold) => {
      second = true;
      return hold;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(second).toBe(false);
    first.shrink(10);
    const hold = await waiting;
    expect(memory.held).toBe(90);
    hold.release();
    first.release();
    expect(memory.held).toBe(0);
  });

  /**
   * What one person keeps (sizes known) takes at most half of what the
   * server holds (50 of 100 here) with what they ask; a person who keeps
   * nothing may always take one; the system's own work (null) is one more
   * person. A running statement's worst case (`running`) is the server's
   * alone until its result is read (a number: read to that size).
   */
  type Kind = "known" | "running" | number;
  const SHARES: {
    case: string;
    holds: [string | null, number, Kind?][];
    asks: [string | null, number, Kind?];
    answer: "held" | "their own share" | "the server is busy";
  }[] = [
    {
      case: "four running statements of one person, as many as they may run",
      holds: [
        ["ada", 25, "running"],
        ["ada", 25, "running"],
        ["ada", 25, "running"],
      ],
      asks: ["ada", 25, "running"],
      answer: "held",
    },
    {
      case: "a running statement beside little kept",
      holds: [["ada", 10]],
      asks: ["ada", 40, "running"],
      answer: "held",
    },
    {
      case: "a running statement beside what they keep",
      holds: [["ada", 40]],
      asks: ["ada", 20, "running"],
      answer: "their own share",
    },
    {
      case: "a result read to its size, then more",
      holds: [["ada", 60, 45]],
      asks: ["ada", 10],
      answer: "their own share",
    },
    {
      case: "running statements, then what is kept",
      holds: [
        ["ada", 40, "running"],
        ["ada", 40, "running"],
      ],
      asks: ["ada", 15],
      answer: "held",
    },
    { case: "a first reservation past half", holds: [], asks: ["ada", 80], answer: "held" },
    { case: "up to half", holds: [["ada", 30]], asks: ["ada", 20], answer: "held" },
    {
      case: "past half",
      holds: [["ada", 30]],
      asks: ["ada", 30],
      answer: "their own share",
    },
    {
      case: "past half in several holds",
      holds: [
        ["ada", 25],
        ["ada", 25],
      ],
      asks: ["ada", 1],
      answer: "their own share",
    },
    {
      case: "another's half beside one's own",
      holds: [["ada", 50]],
      asks: ["bo", 50],
      answer: "held",
    },
    {
      case: "within one's share, past the server's room",
      holds: [
        ["ada", 50],
        ["bo", 40],
      ],
      asks: ["cy", 20],
      answer: "the server is busy",
    },
    {
      case: "the system's work, at its own share",
      holds: [[null, 50]],
      asks: [null, 10],
      answer: "their own share",
    },
    {
      case: "a person beside the system's half",
      holds: [[null, 50]],
      asks: ["ada", 50],
      answer: "held",
    },
  ];

  it.each(SHARES)("for $case: $answer", async ({ holds, asks, answer }) => {
    const memory = new ResultMemory(100, 1_000);
    const signal = new AbortController().signal;
    const reserve = (person: string | null, bytes: number, kind: Kind, until?: number) =>
      kind === "known"
        ? memory.reserve(person, bytes, signal, until)
        : memory.reserveWorstCase(person, bytes, signal, until);
    for (const [person, bytes, kind = "known"] of holds) {
      const hold = await reserve(person, bytes, kind);
      if (typeof kind === "number") hold.shrink(kind);
    }
    // Waiting no longer than now: the answer is what it would be after any wait.
    const got = await reserve(asks[0], asks[1], asks[2] ?? "known", performance.now()).then(
      () => "held" as const,
      (error: NoviError) =>
        /as one person may/.test(error.message)
          ? ("their own share" as const)
          : /busy holding other large results/.test(error.message)
            ? ("the server is busy" as const)
            : error.message,
    );
    expect(got).toBe(answer);
  });

  it("passes over a person at their share, and holds no one else up behind them", async () => {
    const memory = new ResultMemory(100, 10_000);
    const signal = new AbortController().signal;
    const first = await memory.reserve("ada", 40, signal);
    const order: string[] = [];
    const theirs = memory.reserve("ada", 30, signal).then((hold) => {
      order.push("ada's second");
      return hold;
    });
    const others = await memory.reserve("bo", 30, signal);
    order.push("bo's");
    expect({ order, waiting: memory.waiting, ada: memory.heldBy("ada") }).toEqual({
      order: ["bo's"],
      waiting: 1,
      ada: 40,
    });
    // Within their share again once their first result is read.
    first.shrink(10);
    const second = await theirs;
    expect({ order, held: memory.held, ada: memory.heldBy("ada") }).toEqual({
      order: ["bo's", "ada's second"],
      held: 70,
      ada: 40,
    });
    for (const hold of [first, second, others]) hold.release();
    expect({ held: memory.held, ada: memory.heldBy("ada"), bo: memory.heldBy("bo") }).toEqual({
      held: 0,
      ada: 0,
      bo: 0,
    });
  });

  it("refuses a person who waited past their share in words of their own results", async () => {
    const memory = new ResultMemory(100, 10_000);
    const signal = new AbortController().signal;
    await memory.reserve("ada", 50, signal);
    const error = await memory
      .reserve("ada", 10, signal, performance.now() + 20)
      .catch((failure: NoviError) => failure);
    expect(error).toMatchObject({
      code: "rate-limited",
      message:
        "Your open results and downloads already hold as much of this server's memory as one person may. Let a download finish or cancel it, or close a dashboard or tab you no longer need, then try again.",
    });
    expect(memory.waiting).toBe(0);
  });
});

describe("a fresh run", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld();
    await world.server.services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: 600 })
      .where(eq(dataSources.id, world.ids.source));
  }, 120_000);
  afterAll(() => world?.stop());

  it("skips the cache, replaces its entry, and is authorized as any run", async () => {
    const run = (fresh?: boolean) =>
      runResult(world.clients.viewer, runRoutes.question, {
        params: { id: world.ids.questions.byStatus },
        body: fresh === undefined ? {} : { fresh },
      });
    expect((await run()).fromCache).toBe(false);
    const cached = await run();
    expect(cached.fromCache).toBe(true);
    world.server.clock.advance(60_000);
    expect((await run(true)).fromCache).toBe(false);
    const replaced = await run();
    expect(replaced.fromCache).toBe(true);
    expect(Date.parse(replaced.computedAt)).toBeGreaterThan(Date.parse(cached.computedAt));
    const refused = await runError(world.clients.nobody, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: { fresh: true },
    });
    expect(refused.code).toBe("not-found");
  });
});
