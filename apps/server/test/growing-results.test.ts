import { call, col, runRoutes, type StructuredQuery } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { executionWaiters, sharedExecutions } from "../src/db/schema.ts";
import { PIECE_BYTES } from "../src/pipeline/stream.ts";
import {
  type Cluster,
  type ClusterOptions,
  ON_POSTGRES,
  type Person,
  POSTGRES_URL,
  startCluster,
} from "./support/cluster.ts";
import { type Answer, open, opening, run, sleep, waitFor } from "./support/cluster-runs.ts";
import type { LargeAnswer } from "./support/counting-driver.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";

/**
 * A run's result holds the server's result memory as it grows, from a
 * first grant of one batch, rather than its worst case from the start: how
 * many statements run at once is the sources' and the people's to bound,
 * the bound on what is held stays true at every batch, a result that
 * cannot grow waits and is then refused whole with its statement stopped,
 * and those that cannot all fit do not stand still: the one a standstill
 * chooses runs again with its whole limit reserved. Against the counting
 * source (`support/counting-driver.ts`), whose large answers are batches
 * of one row of a megabyte.
 */

const MB = 1024 * 1024;
const BUSY = /The server is busy holding other large results/;
const OWN_SHARE = /as much of this server's memory as one person may/;

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

/** `orders` by region, filtered by a value of its own (`marker`), so its statement is its own. */
const marked = (on: Cluster, marker: number): StructuredQuery => ({
  ...on.byRegion(),
  stages: [
    {
      breakouts: [{ name: "region", expr: col("region") }],
      filters: [call(">", [col("total"), { type: "literal", value: marker }])],
    },
  ],
});

/** Gives the source's statements large answers: those whose text or values hold a marker. */
function answerLarge(on: Cluster, answers: Record<string, LargeAnswer>): void {
  on.source.large = (text, params) => {
    for (const [marker, answer] of Object.entries(answers)) {
      if (text.includes(`'${marker}'`) || params.some((value) => String(value) === marker)) {
        return answer;
      }
    }
    return null;
  };
}

/** A person's id. */
const idOf = async (on: Cluster, person: Person) => (await on.client(0, person).me()).user.id;

const whole = (answer: Answer) => [answer.error, answer.result?.rowCount, answer.result?.truncated];

/** Whether a statement the source received is the one marked `marker`. */
const ranWith = (statement: { text: string; params: unknown[] }, marker: number) =>
  statement.text.includes(`'${marker}'`) ||
  statement.params.some((value) => String(value) === String(marker));

describe("on the default limits", () => {
  it("sixteen distinct slow statements of four people all run at once", {
    timeout: 120_000,
  }, async () => {
    cluster = await startCluster({ servers: 1, statementLimit: 16 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { pipeline } = server.services;
    const gate = opening();
    on.source.hold = () => gate.promise;
    const people: Person[] = ["admin", "analyst", "emea", "apac"];
    const runs = people.flatMap((person, p) =>
      Array.from({ length: 4 }, (_, n) => run(on, 0, person, marked(on, -(1_000 + 4 * p + n)))),
    );
    await waitFor(() => on.source.running === 16, 60_000);
    // Each holds its first grant: a sixteenth of what four worst cases held.
    expect({
      peak: on.source.peak,
      held: pipeline.memory.held,
      waiting: pipeline.memory.waiting,
    }).toEqual({ peak: 16, held: 16 * pipeline.limits.resultGrantBytes, waiting: 0 });
    gate.open();
    const answers = await Promise.all(runs);
    expect(answers.map(whole)).toEqual(answers.map(() => [null, 1, false]));
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });
});

describe("results that grow", () => {
  /** One server, results of at most 16 MB, and `held` of them at once. */
  const start = (held: number, more: ClusterOptions["runLimits"] = {}) =>
    startCluster({
      servers: 1,
      statementLimit: 16,
      delayMs: 20,
      runLimits: { maxResultBytes: 16 * MB, heldResultBytes: held, ...more },
    });

  it("never hold more than the bound, and those that cannot all fit run again, each once, and are all answered", {
    timeout: 120_000,
  }, async () => {
    // Waits that would outlast the test: a run ends its wait only by a standstill choosing it.
    cluster = await start(32 * MB, { queueWaitMs: 600_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    let most = 0;
    on.source.onBatch = () => {
      most = Math.max(most, memory.held);
    };
    // Four results of 8 MB, each of one person, each within its person's share: 48 MB at their
    // peaks with room for a batch each, in 32.
    const markers = [-2_001, -2_002, -2_003, -2_004];
    answerLarge(
      on,
      Object.fromEntries(markers.map((marker) => [String(marker), { batches: 8, bytes: MB }])),
    );
    const people: Person[] = ["admin", "analyst", "emea", "apac"];
    const answers = await Promise.all(
      people.map((person, at) => run(on, 0, person, marked(on, markers[at] as number))),
    );
    expect(answers.map(whole)).toEqual(answers.map(() => [null, 8, false]));
    // Read at every batch the source handed over.
    expect(most).toBeGreaterThan(16 * MB);
    expect(most).toBeLessThanOrEqual(32 * MB);
    // Some ran again, each at most once more, its first statement stopped at the source.
    const runs = markers.map(
      (marker) => on.source.received.filter((statement) => ranWith(statement, marker)).length,
    );
    const again = runs.filter((count) => count === 2).length;
    expect({ again: again > 0, most: Math.max(...runs) }).toEqual({ again: true, most: 2 });
    expect(on.source.stoppedReading).toBe(again);
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("leave a source's connections to work that needs no memory while runs wait for their first room", {
    timeout: 120_000,
  }, async () => {
    // Waits that would outlast the test: a run waits for its first room until it is given.
    cluster = await start(32 * MB, { queueWaitMs: 600_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory, limits } = server.services.pipeline;
    // The source has one connection, and other results leave less than a first grant.
    on.source.connections = 1;
    const others = await memory.reserve(
      null,
      32 * MB - limits.resultGrantBytes + 1,
      new AbortController().signal,
    );
    const people: Person[] = ["admin", "analyst", "emea"];
    const waiting = people.map((person, at) => run(on, 0, person, marked(on, -(3_001 + at))));
    await waitFor(() => memory.starting === 3 && on.source.gaveBack === 3);
    // Each came for its room with the connection and gave it back: none holds it, none was sent.
    expect({ leased: on.source.leased, received: on.source.received.length }).toEqual({
      leased: 0,
      received: 0,
    });
    // A download reads with no room of the server's memory: it has the connection.
    const file = await on.client(0, "admin").call(runRoutes.downloadAdHoc, {
      body: { query: marked(on, -3_009), format: "csv" },
    });
    expect(file.status).toBe(200);
    expect({ received: on.source.received.length, starting: memory.starting }).toEqual({
      received: 1,
      starting: 3,
    });
    others.release();
    const answers = await Promise.all(waiting);
    expect(answers.map(whole)).toEqual(answers.map(() => [null, 1, false]));
    // Each ran once, with the one connection, one after another.
    expect({ received: on.source.received.length, peak: on.source.peak }).toEqual({
      received: 4,
      peak: 1,
    });
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("let a stream of small results run beside a large one, and both finish", {
    timeout: 120_000,
  }, async () => {
    // The small results' person holds four first grants (16 MB) within their share (20 MB).
    cluster = await start(40 * MB, { maxResultBytes: 32 * MB });
    const on = cluster;
    // 24 MB, a batch every 20 ms: 28 MB at its peak, more than is left beside the small ones.
    answerLarge(on, {
      large: {
        batches: 24,
        bytes: MB,
        before: () => new Promise((resolve) => setTimeout(resolve, 20)),
      },
    });
    let largeDone = false;
    const large = run(on, 0, "admin", on.native("select 'large' as n")).then((answer) => {
      largeDone = true;
      return answer;
    });
    // Four at a time, one after another, until the large one is answered, and a few after.
    const smalls: Answer[] = [];
    await Promise.all(
      Array.from({ length: 4 }, async (_, lane) => {
        for (let n = 0, after = 0; after < 3; n++) {
          smalls.push(await run(on, 0, "analyst", on.native(`select ${1_000 * lane + n} as n`)));
          if (largeDone) after++;
        }
      }),
    );
    expect(whole(await large)).toEqual([null, 24, false]);
    expect(smalls.filter((answer) => answer.error !== null)).toEqual([]);
    expect(smalls.length).toBeGreaterThanOrEqual(12);
  });

  it("count a person's running results in their share, and serve another person at once", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(32 * MB, { queueWaitMs: 1_500 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    const analyst = await idOf(on, "analyst");
    // Running: nine rows read, room asked for the tenth batch, and the tenth not there yet.
    const last = opening();
    answerLarge(on, {
      running: { batches: 10, bytes: MB, before: (batch) => (batch === 9 ? last.promise : null) },
    });
    const first = run(on, 0, "analyst", on.native("select 'running' as n"));
    await waitFor(() => memory.heldBy(analyst) > 12 * MB);
    // Their next question's first grant passes their share (16 MB) with what that one holds.
    let secondAnswered = false;
    const second = run(on, 0, "analyst", on.native("select 2 as n")).then((answer) => {
      secondAnswered = true;
      return answer;
    });
    await waitFor(() => memory.waiting === 1);
    const other = await run(on, 0, "emea", on.byRegion());
    expect([...whole(other), secondAnswered]).toEqual([null, 1, false, false]);
    expect((await second).error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(OWN_SHARE),
    });
    last.open();
    expect(whole(await first)).toEqual([null, 10, false]);
  });

  it("give back what they hold when their run is cancelled while they wait to grow", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(16 * MB, { queueWaitMs: 600_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    const analyst = await idOf(on, "analyst");
    // Held by other work all along: the result grows to 12 MB of the 16 and waits.
    const others = await memory.reserve(null, 9 * MB, new AbortController().signal);
    answerLarge(on, { cancelled: { batches: 6, bytes: MB } });
    const reader = await open(on, 0, "analyst", on.native("select 'cancelled' as n"));
    await waitFor(() => memory.growing === 1);
    expect(memory.heldBy(analyst)).toBeGreaterThan(4 * MB);
    await reader.cancel();
    await waitFor(() => memory.heldBy(analyst) === 0 && memory.waiting === 0);
    await waitFor(() => on.source.stoppedReading === 1);
    others.release();
    expect(await nothingHeld(server, [analyst])).toEqual(NOTHING);
  });

  it("give a large value in hand its room at once, or drop it and run again with the whole limit", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(16 * MB, { queueWaitMs: 600_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    // One value of 6 MB a row: past a first grant by almost 2 MB, in hand before it is counted.
    answerLarge(on, { wide: { batches: 2, bytes: 6 * MB } });
    // With room for it, it is counted at once.
    expect(whole(await run(on, 0, "analyst", on.native("select 'wide' as n")))).toEqual([
      null,
      2,
      false,
    ]);
    expect(on.source.received.length).toBe(1);
    // Without, it is dropped as it is measured, never held uncounted while its run waits; the run
    // gives back what it holds, waits holding nothing for its whole limit, and runs once more.
    const others = await memory.reserve(null, 11 * MB, new AbortController().signal);
    const again = run(on, 0, "analyst", on.native("select 'wide' as n"));
    await waitFor(() => on.source.stoppedReading === 1 && memory.waiting === 1);
    expect(memory.held).toBe(11 * MB);
    others.release();
    expect(whole(await again)).toEqual([null, 2, false]);
    expect(on.source.received.length).toBe(3);
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("write down what a run sent back learned before its statement is asked again", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(16 * MB, { queueWaitMs: 600_000 });
    const on = cluster;
    const server = on.servers[0];
    if (!server) throw new Error("No server.");
    const { memory } = server.novi.services.pipeline;
    answerLarge(on, { wide: { batches: 2, bytes: 6 * MB } });
    const others = await memory.reserve(null, 11 * MB, new AbortController().signal);
    // The write of what its run learned is held, as a slow round trip would hold it.
    const learning = server.stage.hold((text) =>
      text.startsWith('update "shared_executions" set "reserved"'),
    );
    const sent = run(on, 0, "analyst", on.native("select 'wide' as n"));
    await learning.reached;
    // Its whole limit is there for it now: only the write keeps it from its source. A server
    // lost here leaves a claim that learned nothing, and a statement asked once.
    others.release();
    await sleep(300);
    expect({ received: on.source.received.length, held: memory.held }).toEqual({
      received: 1,
      held: 0,
    });
    learning.release();
    expect(whole(await sent)).toEqual([null, 2, false]);
    expect(on.source.received.length).toBe(2);
    expect(await nothingHeld(server.novi, [])).toEqual(NOTHING);
  });

  it("refuse a run that cannot have its whole limit within its waits, in the words of what it waited for", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(16 * MB, { queueWaitMs: 1_500 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    answerLarge(on, { wide: { batches: 2, bytes: 6 * MB } });
    const others = await memory.reserve(null, 11 * MB, new AbortController().signal);
    const refused = await run(on, 0, "analyst", on.native("select 'wide' as n"));
    expect(refused.error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(BUSY),
    });
    // It ran once: the run that would have run again waited out its budget holding nothing.
    expect({ received: on.source.received.length, stopped: on.source.stoppedReading }).toEqual({
      received: 1,
      stopped: 1,
    });
    others.release();
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("run a statement sent back for room at most twice, whoever takes it over, and refuse with a run refused at its person's share that person's runs waiting on it", {
    timeout: 120_000,
  }, async () => {
    // Results of at most 16 MB in 32: one person's share is 16.
    cluster = await start(32 * MB, { queueWaitMs: 3_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory, executions } = server.services.pipeline;
    const analyst = await idOf(on, "analyst");
    answerLarge(on, {
      kept: { batches: 4, bytes: MB },
      wide: { batches: 2, bytes: 6 * MB },
    });
    // The analyst keeps a result they do not read: with it, their whole limit passes their share.
    const unread = await open(on, 0, "analyst", on.native("select 'kept' as n"));
    await waitFor(() => on.source.completed === 1);
    const kept = memory.heldBy(analyst);
    // Room for a first grant beside it, and not for the wide row past it.
    const others = await memory.reserve(null, 27 * MB - kept, new AbortController().signal);
    const statement = on.native("select 'wide' as n");
    const first = run(on, 0, "analyst", statement);
    // Its row is dropped, its run sent back to wait, holding nothing, for its whole limit.
    await waitFor(() => on.source.stoppedReading === 1 && memory.waiting === 1);
    // The analyst asks again, and another person asks the same: both wait on that execution.
    const again = run(on, 0, "analyst", statement);
    const other = run(on, 0, "admin", statement);
    await waitFor(() => executions.waiters === 3);
    // From here, a run of the analyst's asks for room of its own only if it takes the execution over.
    const reserving = vi.spyOn(memory, "reserve");
    // The analyst's wait runs out at their share: their runs waiting on it are refused with it.
    const [refused, refusedToo] = await Promise.all([first, again]);
    for (const answer of [refused, refusedToo]) {
      expect(answer.error).toMatchObject({
        code: "rate-limited",
        message: expect.stringMatching(OWN_SHARE),
      });
    }
    // The other person takes it over where it was: waiting for its whole limit, not run again.
    await waitFor(() => executions.waiters === 1 && memory.waiting === 1);
    expect(on.source.received.filter((each) => each.text.includes("'wide'")).length).toBe(1);
    others.release();
    expect(whole(await other)).toEqual([null, 2, false]);
    expect(on.source.received.filter((each) => each.text.includes("'wide'")).length).toBe(2);
    // Refused with the first, the analyst's other run never took the execution over.
    expect(reserving.mock.calls.filter(([person]) => person === analyst)).toEqual([]);
    reserving.mockRestore();
    await unread.cancel();
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("run a statement whose run's wait to grow ran out at most once more, however many take it over", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(16 * MB, { queueWaitMs: 3_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory, executions, limits } = server.services.pipeline;
    answerLarge(on, { tall: { batches: 8, bytes: MB } });
    const tall = () => on.source.received.filter((each) => each.text.includes("'tall'")).length;
    // Other work holds all but a first grant: the statement starts, and has nowhere to grow.
    const busy = 16 * MB - limits.resultGrantBytes;
    const others = await memory.reserve(null, busy, new AbortController().signal);
    const gate = opening();
    on.source.hold = () => gate.promise;
    const statement = on.native("select 'tall' as n");
    // Four runs of two people wait on one execution, which the first of them started.
    const people: Person[] = ["analyst", "admin", "analyst", "admin"];
    const runs: Promise<Answer>[] = [];
    for (const [index, person] of people.entries()) {
      runs.push(run(on, 0, person, statement));
      await waitFor(() => executions.waiters === index + 1 && on.source.running === 1);
    }
    gate.open();
    // The first run's wait to grow runs out, its statement started; the second takes the
    // execution over, and its wait for its whole limit runs out with nothing started.
    for (const answer of [await runs[0], await runs[1]]) {
      expect(answer?.error).toMatchObject({
        code: "rate-limited",
        message: expect.stringMatching(BUSY),
      });
    }
    // The third took it over there too: it waits for its whole limit, holding nothing.
    await waitFor(() => executions.waiters === 2 && memory.waiting === 1);
    expect({ received: tall(), stopped: on.source.stoppedReading, held: memory.held }).toEqual({
      received: 1,
      stopped: 1,
      held: busy,
    });
    others.release();
    const answered = await Promise.all([runs[2], runs[3]]);
    expect(answered.map((answer) => (answer ? whole(answer) : null))).toEqual([
      [null, 8, false],
      [null, 8, false],
    ]);
    expect(tall()).toBe(2);
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("let a client that stops reading hold a result only until it is found stalled", {
    timeout: 120_000,
  }, async () => {
    cluster = await start(16 * MB, { stallMs: 1_000, queueWaitMs: 60_000 });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    const admin = await idOf(on, "admin");
    answerLarge(on, { unread: { batches: 10, bytes: MB }, after: { batches: 6, bytes: MB } });
    // Read as far as its first line, then not at all: once its rows are all read, its 10 MB are
    // held while it is written.
    const reader = await open(on, 0, "admin", on.native("select 'unread' as n"));
    await waitFor(() => on.source.completed === 1 && memory.heldBy(admin) < 11 * MB);
    // Another's result grows past what is left, and is answered whole once the stalled run ends.
    const after = await run(on, 0, "analyst", on.native("select 'after' as n"));
    expect(whole(after)).toEqual([null, 6, false]);
    await reader.cancel().catch(() => undefined);
    expect(await nothingHeld(server, [admin])).toEqual(NOTHING);
  });
});

describe("a result as it is written", () => {
  it("is queued a piece at a time, and holds its memory until its client has taken its last piece", {
    timeout: 120_000,
  }, async () => {
    cluster = await startCluster({
      servers: 1,
      statementLimit: 16,
      delayMs: 20,
      runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 32 * MB },
    });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory } = server.services.pipeline;
    const analyst = await idOf(on, "analyst");
    // One value of 6 MB: one line of the answer.
    answerLarge(on, { wide: { batches: 1, bytes: 6 * MB } });
    const reader = await open(on, 0, "analyst", on.native("select 'wide' as n"));
    await waitFor(() => on.source.completed === 1);
    const read = { pieces: 0, largest: 0, bytes: 0, releasedEarly: 0 };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read.pieces++;
      read.largest = Math.max(read.largest, value.byteLength);
      read.bytes += value.byteLength;
      // Until its value has been read whole, its memory is held.
      if (read.bytes < 6 * MB && memory.heldBy(analyst) === 0) read.releasedEarly++;
      // A reader slower than the writer: the last pieces wait in the queue when the last is written.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect({
      many: read.pieces > (6 * MB) / PIECE_BYTES,
      withinPiece: read.largest <= PIECE_BYTES,
      whole: read.bytes > 6 * MB,
      releasedEarly: read.releasedEarly,
    }).toEqual({ many: true, withinPiece: true, whole: true, releasedEarly: 0 });
    await waitFor(() => memory.heldBy(analyst) === 0);
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });
});

describe("a result past its time while it waits to grow", () => {
  it("is ended with its statement's time, with every run sharing it, and gives back what it holds", {
    timeout: 120_000,
  }, async () => {
    cluster = await startCluster({
      servers: 1,
      statementLimit: 16,
      delayMs: 20,
      runLimits: {
        maxResultBytes: 16 * MB,
        heldResultBytes: 16 * MB,
        queueWaitMs: 600_000,
        timeoutMs: 2_000,
      },
    });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory, executions } = server.services.pipeline;
    const others = await memory.reserve(null, 9 * MB, new AbortController().signal);
    answerLarge(on, { late: { batches: 6, bytes: MB } });
    const started = run(on, 0, "analyst", on.native("select 'late' as n"));
    await waitFor(() => memory.growing === 1);
    // Another person's run joins the execution waiting to grow.
    const joined = run(on, 0, "admin", on.native("select 'late' as n"));
    await waitFor(() => executions.waiters === 2);
    const [first, second] = await Promise.all([started, joined]);
    expect([first.error?.code, second.error?.code]).toEqual(["query-timeout", "query-timeout"]);
    expect({ received: on.source.received.length, stopped: on.source.stoppedReading }).toEqual({
      received: 1,
      stopped: 1,
    });
    others.release();
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });
});

const ON = [
  { kind: "pglite" as const, title: "on PGlite" },
  { kind: "postgres" as const, title: ON_POSTGRES },
];

for (const { kind, title } of ON) {
  describe.skipIf(kind === "postgres" && POSTGRES_URL === null)(title, () => {
    describe("a shared execution whose result waits to grow", () => {
      it("is joined by another person, and both are answered once there is room", {
        timeout: 120_000,
      }, async () => {
        cluster = await startCluster({
          servers: 1,
          database: kind,
          statementLimit: 16,
          delayMs: 20,
          runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 16 * MB, queueWaitMs: 600_000 },
        });
        const on = cluster;
        const server = on.servers[0]?.novi;
        if (!server) throw new Error("No server.");
        const { memory, executions } = server.services.pipeline;
        const others = await memory.reserve(null, 9 * MB, new AbortController().signal);
        answerLarge(on, { shared: { batches: 6, bytes: MB } });
        const started = run(on, 0, "analyst", on.native("select 'shared' as n"));
        await waitFor(() => memory.growing === 1);
        const joined = run(on, 0, "admin", on.native("select 'shared' as n"));
        await waitFor(() => executions.waiters === 2);
        others.release();
        const answers = await Promise.all([started, joined]);
        expect(answers.map(whole)).toEqual([
          [null, 6, false],
          [null, 6, false],
        ]);
        expect(on.source.received.length).toBe(1);
        expect(await nothingHeld(server, [])).toEqual(NOTHING);
      });

      it("is taken over by a run on another server when its runner is refused room", {
        timeout: 120_000,
      }, async () => {
        cluster = await startCluster({
          servers: 2,
          database: kind,
          statementLimit: 16,
          delayMs: 20,
          runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 16 * MB, queueWaitMs: 5_000 },
        });
        const on = cluster;
        const [first, second] = on.servers;
        if (!first || !second) throw new Error("No servers.");
        const { memory } = first.novi.services.pipeline;
        // The first server's memory is held by other work all along; the second's is free.
        const others = await memory.reserve(null, 9 * MB, new AbortController().signal);
        answerLarge(on, { handed: { batches: 6, bytes: MB } });
        const started = run(on, 0, "analyst", on.native("select 'handed' as n"));
        await waitFor(() => memory.growing === 1);
        const remote = run(on, 1, "admin", on.native("select 'handed' as n"));
        const waiters = async () =>
          Number(
            rowsOf(await on.db.execute(sql`select count(*)::int as n from ${executionWaiters}`))[0]
              ?.n ?? 0,
          );
        await waitFor(async () => (await waiters()) === 1);
        // Growth queues the result, with the statement's own deadline still in force.
        // Publishing that change can finish after the other server joins.
        await waitFor(async () => {
          const [claim] = rowsOf(
            await on.db.execute(
              sql`select status, isfinite(deadline_at) as timed from ${sharedExecutions} where finished_at is null`,
            ),
          );
          return claim?.status === "waiting" && claim.timed === true;
        });
        const [refused, takenOver] = await Promise.all([started, remote]);
        expect(refused.error).toMatchObject({
          code: "rate-limited",
          message: expect.stringMatching(BUSY),
        });
        expect(whole(takenOver)).toEqual([null, 6, false]);
        // The first statement was stopped at the source; the second server ran it again.
        expect({ received: on.source.received.length, stopped: on.source.stoppedReading }).toEqual({
          received: 2,
          stopped: 1,
        });
        others.release();
        expect(await nothingHeld(first.novi, [])).toEqual(NOTHING);
        expect(await nothingHeld(second.novi, [])).toEqual(NOTHING);
      });

      it("is started with its whole limit by the server that takes it over, as its runner learned", {
        timeout: 120_000,
      }, async () => {
        cluster = await startCluster({
          servers: 2,
          database: kind,
          statementLimit: 16,
          delayMs: 20,
          runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 16 * MB, queueWaitMs: 5_000 },
        });
        const on = cluster;
        const [first, second] = on.servers;
        if (!first || !second) throw new Error("No servers.");
        const here = first.novi.services.pipeline;
        const there = second.novi.services.pipeline;
        const busy = 16 * MB - here.limits.resultGrantBytes;
        // On both servers other work holds all but a first grant.
        const others = await here.memory.reserve(null, busy, new AbortController().signal);
        const othersThere = await there.memory.reserve(null, busy, new AbortController().signal);
        answerLarge(on, { learned: { batches: 6, bytes: MB } });
        const claims = async () =>
          rowsOf(
            await on.db.execute(
              sql`select status, reserved, server_id from ${sharedExecutions} order by status`,
            ),
          );
        const started = run(on, 0, "analyst", on.native("select 'learned' as n"));
        await waitFor(() => here.memory.growing === 1);
        const remote = run(on, 1, "admin", on.native("select 'learned' as n"));
        await waitFor(async () => {
          const [row] = rowsOf(
            await on.db.execute(sql`select count(*)::int as n from ${executionWaiters}`),
          );
          return Number(row?.n ?? 0) === 1;
        });
        // The runner's wait to grow runs out: it is refused, and its claim keeps what it learned.
        expect((await started).error).toMatchObject({
          code: "rate-limited",
          message: expect.stringMatching(BUSY),
        });
        // The second server claims the statement where the first left it: with its place at the
        // source, it waits for its whole limit, holding nothing, and sends its source nothing.
        // Its claim says it waits, so no run's time runs on a server waiting on it.
        await waitFor(
          async () => there.memory.waiting === 1 && (await claims())[0]?.status === "waiting",
        );
        expect(await claims()).toEqual([
          { status: "waiting", reserved: true, server_id: second.novi.services.membership?.id },
        ]);
        expect({
          received: on.source.received.length,
          stopped: on.source.stoppedReading,
          held: there.memory.held,
        }).toEqual({ received: 1, stopped: 1, held: busy });
        othersThere.release();
        expect(whole(await remote)).toEqual([null, 6, false]);
        expect(on.source.received.length).toBe(2);
        // Finished, with nobody else waiting for its result: nothing of the claim stays.
        await waitFor(async () => (await claims()).length === 0);
        others.release();
        expect(await nothingHeld(first.novi, [])).toEqual(NOTHING);
        expect(await nothingHeld(second.novi, [])).toEqual(NOTHING);
      });
    });

    describe("a claimed statement whose runner waits for its result's room", () => {
      // A statement's time is two seconds here, and the runner waits longer than that for room
      // (within its waits' thirty seconds): time that went on for the runs waiting on the other
      // server would end them before the room is given back.
      for (const wait of ["its first room", "its whole limit"] as const) {
        it(`stops the time of runs waiting on another server while it waits for ${wait}`, {
          timeout: 120_000,
        }, async () => {
          cluster = await startCluster({
            servers: 2,
            database: kind,
            statementLimit: 8,
            delayMs: 5,
            runLimits: {
              timeoutMs: 2_000,
              queueWaitMs: 30_000,
              maxResultBytes: 8 * MB,
              heldResultBytes: 16 * MB,
            },
          });
          const on = cluster;
          const [first, second] = on.servers;
          if (!first || !second) throw new Error("No servers.");
          const here = first.novi.services.pipeline;
          const again = wait === "its whole limit";
          // A result of six megabytes in a room with five left: its run is sent back once it
          // has started, and waits for its whole limit holding nothing.
          if (again) answerLarge(on, { held: { batches: 1, bytes: 6 * MB, way: "take" } });
          const others = await here.memory.reserve(
            null,
            (again ? 11 : 16) * MB,
            new AbortController().signal,
          );
          const statuses = async () =>
            rowsOf(await on.db.execute(sql`select status from ${sharedExecutions}`)).map(
              (row) => row.status,
            );
          const query = on.native("select 'held' as n");
          const local = run(on, 0, "analyst", query);
          await waitFor(
            async () => here.memory.waiting === 1 && (await statuses()).join() === "waiting",
          );
          expect(on.source.received.length).toBe(again ? 1 : 0);
          const remote = run(on, 1, "admin", query);
          await waitFor(async () => {
            const [row] = rowsOf(
              await on.db.execute(sql`select count(*)::int as n from ${executionWaiters}`),
            );
            return Number(row?.n ?? 0) === 1;
          });
          // Longer than a statement's time: only a stopped clock outlasts it.
          await sleep(2_400);
          expect(await statuses()).toEqual(["waiting"]);
          expect(here.memory.waiting).toBe(1);
          others.release();
          expect([(await local).error, (await remote).error]).toEqual([null, null]);
          expect(on.source.received.length).toBe(again ? 2 : 1);
          expect(await nothingHeld(first.novi, [])).toEqual(NOTHING);
          expect(await nothingHeld(second.novi, [])).toEqual(NOTHING);
        });
      }
    });
  });
}
