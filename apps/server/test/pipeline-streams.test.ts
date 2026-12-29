import { type HeldData, type HeldPart, type HeldValues, valueBytes } from "@novi/connectors";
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
import { type MemoryHold, MemoryRefusal, ResultMemory } from "../src/pipeline/memory.ts";
import {
  bytePieces,
  type HeldResultSet,
  PIECE_BYTES,
  QUEUE_BYTES,
  resultLines,
} from "../src/pipeline/stream.ts";
import { sampleWorld } from "./support/sample-copies.ts";
import {
  rawRequest,
  rawRunEvents,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * How runs reach their clients: identical statements shared across
 * requests, writing that waits for the client, results in pieces, the
 * server's bound on results held, heartbeats that say what a run waits
 * for, and runs that skip the cache.
 */

/** A result of columns held as `data`, as far as writing it goes. */
const resultOf = (data: HeldData[]): HeldResultSet => ({
  version: 1,
  runId: "run",
  timeZone: "UTC",
  columns: [],
  data,
  rowCount: 0,
  truncated: false,
  durationMs: 0,
  computedAt: "",
  fromCache: false,
});

/** `values` packed a hundred at a time, one longer than a piece's quarter by itself. */
function inParts<T extends string | number | null>(values: readonly T[]): HeldValues<T> {
  const parts: HeldPart<T>[] = [];
  const pack = (some: T[]) => {
    const bytes = some.reduce((sum, value) => sum + valueBytes(value), 0);
    const [only] = some;
    const long = some.length === 1 && String(only).length > PIECE_BYTES / 4;
    if (some.length > 0) {
      parts.push({ rows: some.length, bytes, json: long ? [only as T] : JSON.stringify(some) });
    }
  };
  let some: T[] = [];
  for (const value of values) {
    const long = String(value).length > PIECE_BYTES / 4;
    if (long || some.length === 100) {
      pack(some);
      some = [];
    }
    if (long) pack([value]);
    else some.push(value);
  }
  pack(some);
  const sum = (of: "rows" | "bytes") => parts.reduce((all, part) => all + part[of], 0);
  return { parts, rows: sum("rows"), bytes: sum("bytes") };
}

/** Each output row costs SQLite millions of steps, so it runs for minutes unless stopped. */
const ENDLESS =
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c WHERE x % 5000000 = 0";
/** A few seconds of work for SQLite, returning one row: longer than twenty requests take to arrive. */
const SECONDS = (n: number) =>
  `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 30000000) SELECT count(*) + ${n} AS n FROM c`;

/** Every order with a hundred characters of text of its own: about 1.3 MB as sent. */
const WIDE = "SELECT id, id || replace(hex(zeroblob(100)), '00', 'x') AS text FROM orders";

/** A first grant as a run takes it: at once where the line gives it, or after waiting for its turn. */
async function firstGrant(
  memory: ResultMemory,
  person: string | null,
  cap: number,
  signal: AbortSignal,
  waitUntil?: number,
): Promise<MemoryHold> {
  const place = memory.firstPlace(person, cap);
  for (;;) {
    const hold = place.take();
    if (hold !== null) return hold;
    await place.turn(signal, waitUntil);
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
  // One person's runs are prepared one after another, and one that waits its whole time for that
  // turn is refused: here each has the usual time, which no line of twenty-five takes.
  beforeAll(async () => {
    world = await sampleWorld({ runLimits: { perUser: 1, heartbeatMs: 50, maxWaiters: 25 } });
  });
  afterAll(() => world?.stop());

  it("run once for twenty runs sent at once, none waiting for a place", async () => {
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
    await waitFor(() => pipeline.gate.running(`source:${world.ids.source}`) === 0);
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
    // A stream's first event comes before its run waits on the statement: one still on its way
    // would be refused in place of the next.
    await waitFor(() => pipeline.executions.waiters === 25);
    expect(pipeline.executions.size).toBe(1);
    const error = await runError(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    expect(error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/waiting for this same query/),
    });
    for (const reader of open) await reader.cancel();
    await waitFor(() => pipeline.executions.size === 0);
  });
});

describe("a run past its person's one place", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld({ runLimits: { perUser: 1, queueWaitMs: 300, heartbeatMs: 50 } });
  });
  afterAll(() => world?.stop());

  it("says in heartbeats that it waits, and the one before it that it runs", async () => {
    const holding = await rawRequest(world.server, world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.native(`${ENDLESS} AND x > 4`) },
    });
    // A heartbeat while its driver is still opening can say waiting.
    const held = await readUntil(holding, (events) =>
      events.some((event) => event.type === "heartbeat" && event.state === "running"),
    );
    expect(held.events).toContainEqual({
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
    expect(waiting).not.toContainEqual({ type: "heartbeat", state: "running" });
    expect(waiting.find((event) => event.type === "error")).toMatchObject({
      error: { code: "rate-limited" },
    });
    await held.reader.cancel();
  });
});

describe("a client that does not read", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld({ runLimits: { stallMs: 500, heartbeatMs: 50 } });
  });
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
    await waitFor(() => pipeline.memory.held === 0 && pipeline.executions.size === 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const recorded = await world.server.services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.dashboardId, dashboard.id));
    // The cards not yet begun were never run.
    expect(recorded.length).toBeLessThan(12);
    await reader.cancel().catch(() => undefined);
  });

  it("makes a large value's line as it writes it, from the value itself, as JSON writes it", () => {
    // Characters JSON escapes, ones of three bytes, and a pair of code units at the end.
    const large = `${'é"\n\u0001'.repeat(400_000)}😀`;
    // In a column as it is, and in a packed one beside others.
    const held: HeldData[] = [[large, "b"], inParts(["a", large, "b"])];
    const [first = [], , packed = []] = [...resultLines(resultOf(held))].map((line) => [...line]);
    const event = { type: "result-values", key: undefined, column: 0, start: 0, values: [large] };
    expect(first.join("") === `${JSON.stringify(event)}\n`).toBe(true);
    const both = { ...event, column: 1, values: ["a", large] };
    expect(packed.join("") === `${JSON.stringify(both)}\n`).toBe(true);
    for (const parts of [first, packed]) {
      // No part holds the value whole: each is a part of it, escaped (six characters at most for one).
      expect(Math.max(...parts.map(({ length }) => length))).toBeLessThanOrEqual(7 * PIECE_BYTES);
      // Its bytes, a piece at a time, are the line's, no piece past a piece's size.
      const pieces = parts.flatMap((text) => [...bytePieces(text)]);
      expect(Buffer.concat(pieces).equals(Buffer.from(parts.join("")))).toBe(true);
      expect(pieces.every(({ length }) => length > 0 && length <= PIECE_BYTES)).toBe(true);
    }
  });

  it("cuts a packed column's lines where it cuts those of its values, each once it is full", () => {
    // Texts of many sizes, some as long as a piece, one longer; codes; and missing ones.
    const texts = Array.from({ length: 9000 }, (_, row) =>
      row % 10 === 0 ? null : row % 1777 === 0 ? "é".repeat(PIECE_BYTES / 2) : `"${row}\n имя`,
    );
    texts.push("x".repeat(PIECE_BYTES + 1), "last");
    const codes = texts.map((_, row) => (row % 90) - 1);
    const dictionary = Array.from({ length: 89 }, (_, code) => `word "${code}"`);
    const plain: HeldData[] = [texts, { codes, dictionary }];
    const packed: HeldData[] = [inParts(texts), { codes: inParts(codes), dictionary }];
    const lines = (data: HeldData[]) =>
      [...resultLines(resultOf(data), "k", 3)].map((line) => [...line].join(""));
    expect(lines(packed)).toEqual(lines(plain));
    const read = lines(packed).map((line) => runEventSchema.parse(JSON.parse(line)));
    const given = read.flatMap((event): unknown[] =>
      "values" in event ? (event.values ?? []) : [],
    );
    expect(given).toEqual(texts);
    expect(read.flatMap((event) => ("codes" in event ? event.codes : []))).toEqual(codes);
    for (const [index, event] of read.entries()) {
      if (event.type !== "result-values" || !event.values) continue;
      const sizes = (event.values as (string | null)[]).map(valueBytes);
      const before = sizes.slice(0, -1).reduce((sum, size) => sum + size, 0);
      expect(before).toBeLessThan(PIECE_BYTES);
      // Only the last of a column is less than full.
      const next = read[index + 1];
      if (next?.type === "result-values" && next.column === event.column) {
        expect(before + (sizes.at(-1) ?? 0)).toBeGreaterThanOrEqual(PIECE_BYTES);
        expect(next.start).toBe(event.start + sizes.length);
      }
    }
  });
});

describe("the bound on results the server holds", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld({
      runLimits: {
        maxResultBytes: 400_000,
        heldResultBytes: 400_000,
        queueWaitMs: 300,
        stallMs: 10_000,
      },
    });
  });
  afterAll(() => world?.stop());

  it("refuses a run while the results held leave no room for its first grant", async () => {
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
   * Everything a person holds is theirs, their running results included:
   * at most half of what the server holds (50 of 100 here) with what they
   * ask, unless they hold nothing else. A result grows in grants of 5 here
   * (`growing`, then grown to the size given); `grow` asks the last hold to
   * grow to the size given; the system's own work (null) is one more person.
   */
  type Kind = "known" | "growing" | "grow";
  const SHARES: {
    case: string;
    holds: [string | null, number, Kind?][];
    asks: [string | null, number, Kind?];
    answer: "held" | "their own share" | "the server is busy";
  }[] = [
    {
      case: "four running results of one person, each at its first grant",
      holds: [
        ["ada", 5, "growing"],
        ["ada", 5, "growing"],
        ["ada", 5, "growing"],
      ],
      asks: ["ada", 5, "growing"],
      answer: "held",
    },
    {
      case: "a running result counted as theirs",
      holds: [["ada", 40, "growing"]],
      asks: ["ada", 20],
      answer: "their own share",
    },
    {
      case: "a running result beside little kept",
      holds: [["ada", 10]],
      asks: ["ada", 5, "growing"],
      answer: "held",
    },
    {
      case: "a result growing past half beside what they keep",
      holds: [
        ["ada", 30],
        ["ada", 15, "growing"],
      ],
      asks: ["ada", 25, "grow"],
      answer: "their own share",
    },
    {
      case: "a result alone growing past half",
      holds: [["ada", 40, "growing"]],
      asks: ["ada", 70, "grow"],
      answer: "held",
    },
    {
      case: "a result growing past the server's room",
      holds: [
        ["bo", 60],
        ["ada", 30, "growing"],
      ],
      asks: ["ada", 50, "grow"],
      answer: "the server is busy",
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
    const memory = new ResultMemory(100, 1_000, 5);
    const signal = new AbortController().signal;
    let last: MemoryHold | null = null;
    const take = async (person: string | null, bytes: number, kind: Kind, until?: number) => {
      if (kind === "known") {
        last = await memory.reserve(person, bytes, signal, until);
      } else if (kind === "growing") {
        last = await firstGrant(memory, person, 100, signal, until);
        await last.grow(bytes, signal, until);
      } else {
        await last?.grow(bytes, signal, until);
      }
    };
    for (const [person, bytes, kind = "known"] of holds) await take(person, bytes, kind);
    // Waiting no longer than now: the answer is what it would be after any wait.
    const got = await take(asks[0], asks[1], asks[2] ?? "known", performance.now()).then(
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
      message: expect.stringMatching(/^Your open results and downloads/),
    });
    expect(memory.waiting).toBe(0);
  });

  it("grows a result from its first grant to what it asks", async () => {
    const memory = new ResultMemory(100, 1_000, 8);
    const signal = new AbortController().signal;
    const hold = await firstGrant(memory, "ada", 30, signal);
    expect(hold.bytes).toBe(8);
    // Within what it holds: nothing to ask.
    await hold.grow(5, signal);
    expect(hold.bytes).toBe(8);
    await hold.grow(29, signal);
    expect(hold.bytes).toBe(29);
    // A first grant is never more than its result may hold.
    const small = await firstGrant(memory, "ada", 3, signal);
    expect(small.bytes).toBe(3);
    small.release();
    // More than the server ever holds is refused at once, and what it held is kept until released.
    await expect(hold.grow(101, signal)).rejects.toMatchObject({ code: "rate-limited" });
    hold.shrink(12);
    expect({ held: memory.held, ada: memory.heldBy("ada") }).toEqual({ held: 12, ada: 12 });
    hold.release();
    expect({ held: memory.held, ada: memory.heldBy("ada") }).toEqual({ held: 0, ada: 0 });
  });

  it("lets a result grow before it starts another, and the oldest result first", async () => {
    const memory = new ResultMemory(100, 10_000, 10);
    const signal = new AbortController().signal;
    const older = await firstGrant(memory, "ada", 100, signal);
    const younger = await firstGrant(memory, "bo", 100, signal);
    const full = await memory.reserve("cy", 80, signal);
    const order: string[] = [];
    const starting = firstGrant(memory, "dee", 100, signal).then((hold) => {
      order.push("dee starts");
      return hold;
    });
    const youngerGrows = younger.grow(20, signal).then(() => order.push("bo grows"));
    const olderGrows = older.grow(20, signal).then(() => order.push("ada grows"));
    await new Promise((resolve) => setImmediate(resolve));
    expect({ order, waiting: memory.waiting, growing: memory.growing }).toEqual({
      order: [],
      waiting: 3,
      growing: 2,
    });
    // Room for one grant: the oldest result's, though it asked last.
    full.shrink(70);
    await olderGrows;
    expect(order).toEqual(["ada grows"]);
    full.shrink(50);
    await Promise.all([youngerGrows, starting]);
    expect(order).toEqual(["ada grows", "bo grows", "dee starts"]);
    expect(memory.held).toBe(20 + 20 + 50 + 10);
  });

  it("ends a standstill: the youngest results are refused, the oldest finish whole", async () => {
    const memory = new ResultMemory(100, 10_000, 5);
    const signal = new AbortController().signal;
    const holds: MemoryHold[] = [];
    for (const person of ["ada", "bo", "cy", "dee"]) {
      const hold = await firstGrant(memory, person, 100, signal);
      await hold.grow(25, signal);
      holds.push(hold);
    }
    expect(memory.held).toBe(100);
    // Each needs 40: they cannot all fit, and none would give back what it holds.
    const ends = holds.map((hold) =>
      hold.grow(40, signal).then(
        () => "whole",
        (error: NoviError) => {
          // A refused result gives back what it holds, as its run does.
          hold.release();
          return error instanceof MemoryRefusal ? `${error.code} for a ${error.why}` : error.code;
        },
      ),
    );
    const outcomes = await Promise.all(
      ends.map(async (end, at) => {
        const outcome = await end;
        if (outcome === "whole") {
          await new Promise((resolve) => setImmediate(resolve));
          holds[at]?.release();
        }
        return outcome;
      }),
    );
    // Chosen by the standstill, not refused when its wait ran out.
    expect(outcomes).toEqual(["whole", "whole", "whole", "rate-limited for a standstill"]);
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 0, waiting: 0 });
  });

  it("ends one person's standstill at their share with their youngest result", async () => {
    const memory = new ResultMemory(100, 10_000, 5);
    const signal = new AbortController().signal;
    // Someone else's result, held while it is written: the server is not at a standstill.
    const written = await memory.reserve("bo", 40, signal);
    const theirs: MemoryHold[] = [];
    for (let n = 0; n < 3; n++) {
      const hold = await firstGrant(memory, "ada", 100, signal);
      await hold.grow(15, signal);
      theirs.push(hold);
    }
    const ends = theirs.map((hold) =>
      hold.grow(25, signal).then(
        () => "whole",
        (error: NoviError) => {
          hold.release();
          return error.message;
        },
      ),
    );
    const [first, second, third] = await Promise.all([
      ends[0],
      ends[1]?.then(async (outcome) => {
        theirs[0]?.release();
        return outcome;
      }),
      ends[2],
    ]);
    expect(first).toBe("whole");
    expect(third).toMatch(/as much of this server's memory as one person may/);
    expect(second).toBe("whole");
    expect(memory.heldBy("bo")).toBe(40);
    for (const hold of [...theirs, written]) hold.release();
    expect(memory.held).toBe(0);
  });

  it("never counts more than its limit, whatever grows and gives back, and leaves nothing waiting", async () => {
    const memory = new ResultMemory(1_000, 2_000, 16);
    const signal = new AbortController().signal;
    let most = 0;
    // A fixed sequence, so a failure is the same on every run.
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const result = async (person: string, size: number) => {
      const hold = await firstGrant(memory, person, 400, signal);
      try {
        for (let bytes = 0; bytes < size; ) {
          bytes = Math.min(size, bytes + 1 + Math.floor(next() * 60));
          await hold.grow(bytes, signal);
          most = Math.max(most, memory.held);
          await new Promise((resolve) => setImmediate(resolve));
        }
        return "whole";
      } catch (error) {
        return (error as NoviError).code;
      } finally {
        hold.release();
      }
    };
    const people = ["ada", "bo", "cy", "dee", "eve"];
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, (_, at) =>
        result(people[at % people.length] as string, 50 + Math.floor(next() * 350)),
      ),
    );
    expect(most).toBeLessThanOrEqual(1_000);
    expect(outcomes.filter((outcome) => outcome === "whole").length).toBeGreaterThan(0);
    expect(new Set(outcomes)).toEqual(
      new Set(outcomes.filter((outcome) => outcome === "whole" || outcome === "rate-limited")),
    );
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 0, waiting: 0 });
  });

  it("gives up a wait to grow when its run is cancelled, and gives back what it holds", async () => {
    const memory = new ResultMemory(100, 10_000, 10);
    const never = new AbortController().signal;
    const full = await memory.reserve("bo", 90, never);
    const hold = await firstGrant(memory, "ada", 100, never);
    const stop = new AbortController();
    const growing = hold.grow(30, stop.signal).catch((error: NoviError) => error.code);
    await new Promise((resolve) => setImmediate(resolve));
    expect(memory.growing).toBe(1);
    stop.abort();
    expect(await growing).toBe("query-cancelled");
    hold.release();
    full.release();
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 0, waiting: 0 });
  });
});

describe("a run under the usual limits", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld();
    await world.server.services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: 600 })
      .where(eq(dataSources.id, world.ids.source));
  });
  afterAll(() => world?.stop());

  it("writes a large result in pieces, each a line of its own", async () => {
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

  it("asked for fresh skips the cache, replaces its entry, and is authorized as any run", async () => {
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
