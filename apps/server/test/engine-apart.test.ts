import { channel } from "node:diagnostics_channel";
import { createConnectContext, HostGroup, hostedDriver, type RunOptions } from "@novi/connectors";
import {
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runEventSchema,
  runRoutes,
  valueAt,
  visitorRoutes,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { ResultMemory } from "../src/pipeline/memory.ts";
import { ServerRoom, WaitBudget } from "../src/pipeline/room.ts";
import { runQuery } from "../src/pipeline/run.ts";
import { scopeFor } from "../src/pipeline/scope.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { countingState, createCountingDriver } from "./support/counting-driver.ts";
import { addOwnedQuestion } from "./support/dashboards.ts";
import { expectEngineWait, killOn } from "./support/engine-host.ts";
import { inRounds } from "./support/held.ts";
import { createHolds } from "./support/holds.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { rawRequest, runEvents } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

const waiting = new Set<string>();
const holds = createHolds();
const driver = holds.driver(
  hostedDriver(createCountingDriver(countingState()), {
    entry: new URL("./support/ending-engine.ts", import.meta.url),
    languages: [],
    configure: (_, context) => {
      const tell = context.waitingForEngine;
      context.waitingForEngine = (id, message) => {
        if (message) waiting.add(id);
        else waiting.delete(id);
        tell?.(id, message);
      };
      return { atOnce: 4 };
    },
  }),
);
let server: TestServer;
let a: TestClient;
let b: TestClient;
let c: TestClient;
let d: TestClient;
let source: string;
let start: Date;
let sources = 0;

async function addSource() {
  const { id } = await a.ok(datasourceRoutes.create, {
    body: {
      name: `Source ${++sources}`,
      engine: driver.id,
      settings: { host: "here" },
      access: "query",
    },
  });
  const { revision } = await a.ok(permissionRoutes.data, { params: { id } });
  await a.ok(permissionRoutes.replaceData, {
    params: { id },
    body: {
      revision,
      grants: [
        {
          groupId: EVERYONE_GROUP_ID,
          datasourceId: id,
          level: "query",
          native: true,
          scope: { kind: "source" },
        },
      ],
    },
  });
  return id;
}

beforeAll(async () => {
  server = await createTestServer({ engines: [{ driver, dialect: postgres }] });
  start = server.clock.now();
  a = await server.setupAdmin();
  b = await server.addUser(a, { name: "Bert", email: "bert@example.com" });
  c = await server.addUser(a, { name: "Cara", email: "cara@example.com" });
  d = await server.addUser(a, { name: "Dan", email: "dan@example.com" });
}, 60_000);
beforeEach(async () => {
  source = await addSource();
});
afterEach(() => server.clock.set(start));
afterAll(() => server?.stop());

const query = (marker: string, datasourceId = source): Query => ({
  version: 1,
  type: "native",
  language: "sql",
  datasourceId,
  text: `SELECT 1 AS ${marker}`,
  tags: [],
});

const restart = {
  code: "query-failed",
  message: expect.stringMatching(/engine was restarted.*Run the question again/),
};

async function ask(client: TestClient, marker: string, id = source) {
  const events = await runEvents(client, runRoutes.adHoc, {
    body: { query: query(marker, id), fresh: true },
  });
  for (const event of events) {
    if (event.type === "error") {
      expect(event.error).toMatchObject(restart);
      return "restarted";
    }
    if (event.type === "result") {
      const pid = Number(valueAt(event.result.data[0] ?? [], 0));
      expect(pid).toBeGreaterThan(1);
      return pid;
    }
  }
  throw new Error("No result or refusal.");
}

/** Hold the first pull so that the statement still owns its host when the marker runs. */
async function beside(people: TestClient[], work: () => Promise<void>) {
  const held = people.map((_, index) =>
    holds.hold({ at: "rows", text: new RegExp(`held_${index}`) }),
  );
  const answers = people.map((client, index) => ask(client, `held_${index}`));
  try {
    await Promise.all(held.map((h) => h.reached));
    await work();
  } finally {
    for (const h of held) h.release();
  }
  return Promise.all(answers);
}

describe("a shared engine that ends", { timeout: 30_000 }, () => {
  it("keeps the pin after the first of two cursors closes across a settings change", async () => {
    const one = held(a, "first_cursor");
    const two = held(a, "second_cursor");
    let newer: ReturnType<typeof held> | undefined;
    try {
      await Promise.all([one.reached, two.reached]);
      const params = { id: source };
      const { settingsVersion } = await a.ok(datasourceRoutes.get, { params });
      await a.ok(datasourceRoutes.update, {
        params,
        body: { settings: { host: "different" }, settingsVersion },
      });
      one.release();
      const old = await one.result;
      newer = held(a, "next_cursor");
      let entered = false;
      void newer.reached.then(() => {
        entered = true;
      });
      await inRounds(() => entered || waiting.size === 1, Boolean, "No admission decision");
      expect(entered).toBe(false);
      two.release();
      expect(await two.result).toBe(old);
      await newer.reached;
      newer.release();
      expect(await newer.result).not.toBe(old);
    } finally {
      one.release();
      two.release();
      newer?.release();
      await Promise.allSettled([one.result, two.result, newer?.result]);
    }
  });

  it.each(["settings change", "expiry"] as const)(
    "waits for the starter’s last cursor across %s without stopping a bystander",
    async (change) => {
      if (change === "expiry") expect(await ask(a, "restart_marker")).toBe("restarted");
      const old = holds.hold({ at: "rows", text: /restart_marker/ });
      const ending = ask(a, "restart_marker");
      await old.reached;
      const answers: ReturnType<typeof ask>[] = [];
      const bystander = holds.hold({ at: "rows", text: /neighbour/ });
      const next = holds.hold({ at: "rows", text: /still_here/ });
      let entered = false;
      void next.reached.then(() => {
        entered = true;
      });
      try {
        if (change === "expiry") server.clock.advance(10 * 60_000);
        else {
          const params = { id: source };
          const { settingsVersion } = await a.ok(datasourceRoutes.get, { params });
          await a.ok(datasourceRoutes.update, {
            params,
            body: { settings: { host: "changed" }, settingsVersion },
          });
        }
        answers.push(ask(c, "neighbour"));
        await bystander.reached;
        answers.push(ask(a, "still_here"));
        await inRounds(() => entered || waiting.size === 1, Boolean, "No admission decision");
        expect(entered).toBe(false);
        answers.push(ask(b, "still_here"));
        await inRounds(
          () => server.services.pipeline.executions.waiters,
          (n) => n === 4,
          "No joiner",
        );
        expect(server.services.pipeline.executions.size).toBe(3);
        const ordinary = await ask(d, "before");
        old.release();
        expect(await ending).toBe("restarted");
        await next.reached;
        next.release();
        bystander.release();
        const [beside, starter, joined] = await Promise.all(answers);
        expect(beside).toBe(ordinary);
        expect(starter).toBeTypeOf("number");
        expect(starter).not.toBe(ordinary);
        expect(joined).toBe(starter);
        expect(await ask(b, "waiter")).toBe(ordinary);
        expect(await ask(c, "after")).toBe(ordinary);
      } finally {
        old.release();
        bystander.release();
        next.release();
        await Promise.allSettled([ending, ...answers]);
      }
    },
  );

  it.each(["question", "download"])(
    "keeps a source place free for ordinary work while a %s waits for a host apart",
    async (kind) => {
      const params = { id: source };
      const { revision } = await a.ok(datasourceRoutes.get, { params });
      await a.ok(datasourceRoutes.update, { params, body: { statementLimit: 3, revision } });
      await beside([b, c], async () => {
        expect(await ask(a, "restart_marker")).toBe("restarted");
      });
      const { gate } = server.services.pipeline;
      const waitingRun = async () => {
        if (kind === "question") return ask(a, "waiting");
        const response = await rawRequest(server, a, runRoutes.downloadAdHoc, {
          body: { query: query("waiting"), format: "csv" },
        });
        return Number((await response.text()).trim().split("\n").at(-1));
      };
      let pending: ReturnType<typeof waitingRun> | undefined;
      try {
        await beside([b, c], async () => {
          pending = waitingRun();
          await inRounds(
            () => waiting.size,
            (n) => n === 1,
            "No host wait",
          );
          expect(gate.running(`source:${source}`)).toBe(2);
          expect(await ask(d, "ordinary")).toBeTypeOf("number");
          expect(waiting.size).toBe(1);
        });
      } finally {
        await pending;
      }
      expect(await pending).toBeGreaterThan(1);
      expect(waiting.size).toBe(0);
      expect(gate.running(`source:${source}`)).toBe(0);
    },
  );

  it.each(["cancel", "close", "admit"] as const)(
    "returns the source place while waiting for room and rechecks it after the offer (%s)",
    async (end) => {
      const { gate } = server.services.pipeline;
      const controller = new AbortController();
      const { signal } = controller;
      const acquire = (userId: string) =>
        gate.enter({ userId, source: { id: source, limit: 1 }, workClass: "question" }, { signal });
      const place = await acquire("first");
      const memory = new ResultMemory(100, 60_000);
      const held = await memory.reserve(null, 100, signal);
      const room = new ServerRoom({
        memory,
        person: "first",
        cap: 100,
        signal,
        budget: new WaitBudget(60_000),
        deadline: () => Infinity,
        pause: () => () => {},
      });
      const connection = await driver.connect(
        {},
        { ...createConnectContext(), engineKey: () => "first" },
      );
      const work = connection.run(
        { kind: "ok" },
        { runId: "first", signal, timeoutMs: 30_000, room, place },
      );
      let other: (() => void) | undefined;
      const key = `source:${source}`;
      try {
        await inRounds(
          () => memory.waiting,
          (n) => n === 1,
          "No room wait",
        );
        expect(gate.running(key)).toBe(0);
        expect(gate.running("user:first")).toBe(1);
        other = await acquire("second");
        held.release();
        await inRounds(
          () => gate.waiting(key),
          (n) => n === 1,
          "No source wait",
        );
        expect(memory.waiting + memory.held).toBe(0);
        if (end === "admit") {
          other();
          const handle = await work;
          expect(memory.held).toBe(100);
          expect(gate.running(key)).toBe(1);
          await handle.batches[Symbol.asyncIterator]().return?.();
        } else {
          const result = expect(work).rejects.toMatchObject({
            code: end === "close" ? "datasource-unavailable" : "query-cancelled",
          });
          // Include the race where the source queue has already given out the place.
          if (end === "cancel") {
            other();
            controller.abort();
          } else await connection.close();
          await result;
        }
      } finally {
        held.release();
        other?.();
        await Promise.allSettled([work, connection.close()]);
        place();
        room.release();
      }
      expect(gate.running(key) + gate.waiting(key) + gate.running("user:first")).toBe(0);
      expect(memory.held + memory.waiting).toBe(0);
    },
  );

  it("gives up an offered first room while waiting for a displaced host apart", async () => {
    const memory = new ResultMemory(100, 60_000);
    const signal = new AbortController().signal;
    const earlier = await memory.reserve("earlier", 100, signal);
    const room = new ServerRoom({
      memory,
      person: "c",
      cap: 100,
      signal,
      budget: new WaitBudget(60_000),
      deadline: () => Infinity,
      pause: () => () => {},
    });
    const connection = await driver.connect(
      {},
      {
        ...createConnectContext(),
        engineKey: (id) => id,
      },
    );
    const run = (runId: string, extra: Partial<RunOptions> = {}) =>
      connection.run({ kind: "ok" }, { runId, signal, timeoutMs: 30_000, ...extra });

    const pending = run("c", { room });
    let behind: ReturnType<ResultMemory["firstPlace"]> | undefined;
    try {
      await inRounds(
        () => memory.waiting,
        (n) => n === 1,
        "No room wait",
      );
      const first = await run("a");
      await run("b");
      earlier.release();
      await inRounds(
        () => waiting.size,
        (n) => n === 1,
        "No host wait",
      );
      expect(memory.held).toBe(0);
      behind = memory.firstPlace("behind", 100);
      const other = behind.take();
      expect(other).not.toBeNull();
      other?.release();
      await first.batches[Symbol.asyncIterator]().return?.();
      await pending;
      expect(memory.held).toBe(100);
    } finally {
      earlier.release();
      behind?.leave();
      await Promise.allSettled([pending, connection.close()]);
      room.release();
    }
    expect(memory.held + memory.waiting).toBe(0);
  });

  it("releases the first grant before a rejected statement's column checks can wait for a host", async () => {
    const connection = await driver.connect({}, createConnectContext());
    const memory = new ResultMemory(100, 60_000);
    const signal = new AbortController().signal;
    const room = new ServerRoom({
      memory,
      person: "reader",
      cap: 100,
      signal,
      budget: new WaitBudget(60_000),
      deadline: () => Infinity,
      pause: () => () => {},
    });
    try {
      await expect(
        connection.run(
          { kind: "sql", text: "SELECT binding_marker", params: [] },
          { signal, runId: "reader", timeoutMs: 30_000, room },
        ),
      ).rejects.toMatchObject({ code: "invalid-query" });
      expect(memory.held).toBe(0);
    } finally {
      room.release();
      await connection.close();
    }
  });

  it.each(["answer", "budget", "cancel"])(
    "charges a pending stop to waiting and pauses both run clocks (%s)",
    async (end) => {
      const { gate, limits } = server.services.pipeline;
      const signal = new AbortController();
      const connection = await driver.connect({}, createConnectContext());
      const first = new AbortController();
      let stopping: Promise<unknown> | undefined;
      const held = await connection.run(
        { kind: "sql", text: "select 1", params: [] },
        {
          signal: first.signal,
          runId: "first",
          timeoutMs: 30_000,
          lingering: (stop) => {
            stopping = stop;
          },
        },
      );
      const states: string[] = [];
      let paused = 0;
      vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
      const place = await gate.enter(
        { userId: "later", source: { id: source, limit: 2 }, workClass: "question" },
        {
          signal: signal.signal,
          onWait: () => states.push("waiting"),
          onRun: () => states.push("running"),
          pause: () => {
            const start = Date.now();
            return () => {
              paused += Date.now() - start;
            };
          },
          waitUntil: performance.now() + Math.min(1000, limits.queueWaitMs),
        },
      );
      try {
        first.abort();
        const later = connection.run(
          { kind: "ok" },
          { signal: signal.signal, runId: "later", timeoutMs: 100, place },
        );
        for (let step = 0; step < 50 && !states.length; step++) await Promise.resolve();
        expect(states.at(-1)).toBe("waiting");
        expect(gate.running(`source:${source}`)).toBe(0);
        vi.advanceTimersByTime(800);
        if (end === "answer") {
          await stopping;
          const handle = await later;
          expect(handle.engineId).toBe(held.engineId);
          expect(place.turns.left).toBe(200);
          expect(states.at(-1)).toBe("running");
          await handle.batches[Symbol.asyncIterator]().return?.();
        } else {
          if (end === "budget") vi.advanceTimersByTime(200);
          else signal.abort();
          await expect(later).rejects.toMatchObject({
            code: end === "budget" ? "rate-limited" : "query-cancelled",
          });
        }
        expect(paused).toBe(end === "budget" ? 1000 : 800);
      } finally {
        vi.useRealTimers();
        signal.abort();
        place();
        await stopping;
        await connection.close();
      }
    },
  );

  it.each(["signed in", "visitor"])(
    "sends waiting while another statement's stop is unanswered (%s)",
    { timeout: 60_000 },
    async (reader) => {
      const q = query("behind_stop");
      const { id } = await a.ok(questionRoutes.create, {
        body: { name: "A pending stop", collectionId: ROOT_COLLECTION_ID, query: q },
      });
      await sharing(a);
      const link = await makeLink(a, { kind: "question", id });
      const guest = server.client();
      const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
      const { gate, limits } = server.services.pipeline;
      const lease = await server.services.connections.lease(source);
      const first = new AbortController();
      let stopped: Promise<unknown> | undefined;
      await lease.connection.run(
        { kind: "sql", text: "SELECT 1", params: [] },
        {
          signal: first.signal,
          runId: "first",
          timeoutMs: 30_000,
          lingering: (stop) => {
            stopped = stop;
          },
        },
      );
      const timers = vi.spyOn(globalThis, "setInterval");
      const acquire = HostGroup.prototype.acquire;
      const spy = vi.spyOn(HostGroup.prototype, "acquire").mockImplementation(function (
        this: HostGroup,
        ...args
      ) {
        // Start the stop in the same turn as admission. The child can
        // answer only after the heartbeat has seen the reader queue.
        first.abort();
        const later = acquire.call(this, ...args);
        if (args[0].ordinary.stops > 0 && !gate.running(`source:${source}`)) {
          const beat = timers.mock.calls.find(([, ms]) => ms === limits.heartbeatMs)?.[0];
          if (typeof beat === "function") beat();
        }
        return later;
      });
      try {
        const response =
          reader === "visitor"
            ? await guest.call(
                visitorRoutes.run,
                {
                  body: { publicationId, cardId: publicationId, parameters: {} },
                },
                link.options,
              )
            : await b.call(runRoutes.adHoc, { body: { query: q, fresh: true } });
        const events = String(response.body)
          .trim()
          .split("\n")
          .map((line) => runEventSchema.parse(JSON.parse(line)));
        expect(events.filter((x) => x.type === "heartbeat")).toEqual([
          { type: "heartbeat", state: "waiting" },
        ]);
        expect(events.some((x) => x.type === "result")).toBe(true);
      } finally {
        first.abort();
        timers.mockRestore();
        spy.mockRestore();
        await stopped;
        lease.release();
      }
    },
  );

  it("sets the cancelling client apart when the engine never answers the stop", async () => {
    const requests = channel("novi.engine.request");
    let pulling = false;
    let stopping = false;
    const notice = (event: unknown) => {
      const { method, entry } = event as { method: string; entry: string };
      if (!entry.endsWith("ending-engine.ts")) return;
      if (method === "next") pulling = true;
      if (method === "stop") stopping = true;
    };
    requests.subscribe(notice);
    try {
      const response = await rawRequest(server, a, runRoutes.adHoc, {
        body: { query: query("unresponsive_marker"), fresh: true },
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("No response stream.");
      try {
        await reader.read();
        await inRounds(() => pulling, Boolean, "The engine never started reading");
      } finally {
        await reader.cancel();
      }
      await inRounds(() => stopping, Boolean, "No stop sent");
      const arrival = ask(b, "during_grace");
      const warning = await inRounds(
        () =>
          server.logs.lines.find(
            (line) => line.datasourceId === source && line.cause === "unresponsive",
          ),
        Boolean,
        "The host never reported the unanswered stop",
      );
      expect(await arrival).toBe(await ask(c, "replacement"));
      expect(warning).toMatchObject({ people: 1, apart: false });
      expect(await ask(a, "again")).not.toBe(await ask(b, "ordinary"));
    } finally {
      requests.unsubscribe(notice);
    }
  });

  it("sets every runner apart, so B fails once and C never fails as A repeats", async () => {
    const log = server.logs.lines.length;
    const failures = { a: 0, b: 0, c: 0 };
    for (const [people, expected] of [
      [[b], { a: 1, b: 1, c: 0 }],
      [[b, c], { a: 2, b: 1, c: 0 }],
      [[b, c], { a: 3, b: 1, c: 0 }],
    ] as const) {
      const [bert, cara] = await beside([...people], async () => {
        if ((await ask(a, "restart_marker")) === "restarted") failures.a++;
      });
      if (bert === "restarted") failures.b++;
      if (cara === "restarted") failures.c++;
      expect(failures).toEqual(expected);
      if (cara !== undefined) expect(bert).not.toBe(cara);
    }
    const warnings = server.logs.lines
      .slice(log)
      .filter((line) => line.level === "warn" && line.datasourceId === source);
    expect(warnings.map(({ people, apart }) => ({ people, apart }))).toEqual([
      { people: 2, apart: false },
      { people: 1, apart: true },
      { people: 1, apart: true },
    ]);
    expect(JSON.stringify(warnings)).not.toMatch(/restart_marker|held_|runIds/);
  });

  it("returns to the shared host ten minutes from the last end, including an end alone", async () => {
    expect(await ask(a, "restart_marker")).toBe("restarted");
    const ordinary = await ask(c, "later");
    expect(await ask(a, "alone")).not.toBe(ordinary);
    const other = await addSource();
    expect(await ask(a, "another", other)).toBe(await ask(c, "also", other));
    server.clock.advance(9 * 60_000);
    expect(await ask(a, "restart_marker")).toBe("restarted");
    server.clock.advance(10 * 60_000 - 1);
    const apart = await ask(a, "still_apart");
    expect(apart).not.toBe(await ask(c, "ordinary"));
    const download = await rawRequest(server, a, runRoutes.downloadAdHoc, {
      body: { query: query("download"), format: "csv" },
    });
    expect(await download.text()).toContain(String(apart));
    server.clock.advance(1);
    expect(await ask(a, "together")).toBe(await ask(c, "ordinary"));
  });

  it("keeps a person and their agents together across tokens and a session", async () => {
    await turnOnAgents(a, { results: "rows" });
    async function askAgent(marker: string) {
      const token = await makeToken(b, ["data:read", "data:sql"]);
      const agent = await connect(server, token.secret);
      try {
        return structured(
          await agent.callTool({ name: "run_query", arguments: { query: query(marker) } }),
        );
      } finally {
        await agent.close();
      }
    }
    expect(await askAgent("restart_marker")).toMatchObject({ error: { code: "query-failed" } });
    const person = await ask(b, "own");
    expect(person).not.toBe(await ask(c, "ordinary"));
    expect(await askAgent("again")).toMatchObject({ data: { rows: [[person]] } });
  });

  it("sets a public link apart, and neither its publisher nor another link of theirs", async () => {
    await sharing(a);
    /** A published dashboard with a card per marker; answers with a visitor's run of a card. */
    async function publish(name: string, markers: string[]) {
      const { id } = await a.ok(dashboardRoutes.create, {
        body: { collectionId: ROOT_COLLECTION_ID, name },
      });
      const cards: string[] = [];
      for (const marker of markers)
        cards.push((await addOwnedQuestion(a, id, { name: marker, query: query(marker) })).cardId);
      const link = await makeLink(a, { kind: "dashboard", id });
      const guest = server.client();
      const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
      return async (card: number) => {
        const result = await answer(guest, link, publicationId, cards[card] ?? "");
        return typeof result === "string" ? result : Number(valueAt(result.data[0] ?? [], 0));
      };
    }
    const first = await publish("First", ["first_before", "first_after"]);
    const second = await publish("Second", ["second_after"]);
    // Review runs the SQL as the publisher. Only the visitor's run ends the host.
    expect(await killOn("support/ending-engine.ts", 1, () => first(0))).toBe(
      "This question cannot be shown.",
    );
    const shared = await ask(a, "publisher");
    expect(shared).toBeTypeOf("number");
    const apart = await first(1);
    expect(apart).toBeTypeOf("number");
    expect(apart).not.toBe(shared);
    expect(await second(0)).toBe(shared);
  });

  it("fails joined runs together but sets only the starter apart", async () => {
    const hold = holds.hold({ at: "rows", text: /restart_marker/ });
    const first = ask(a, "restart_marker");
    await hold.reached;
    const joined = ask(b, "restart_marker");
    try {
      await inRounds(
        () => server.services.pipeline.executions.waiters,
        (n) => n === 2,
        "No joiner",
      );
      expect(server.services.pipeline.executions.size).toBe(1);
    } finally {
      hold.release();
    }
    expect(await Promise.all([first, joined])).toEqual(["restarted", "restarted"]);
    const ordinary = await ask(c, "later");
    expect(await ask(b, "waiter")).toBe(ordinary);
    expect(await ask(a, "starter")).not.toBe(ordinary);
  });

  it("says where the starter's time ran out when both hosts apart are busy", async () => {
    expect(
      await beside([b, c], async () => {
        expect(await ask(a, "restart_marker")).toBe("restarted");
      }),
    ).toEqual(["restarted", "restarted"]);
    await beside([a, b], () => expectEngineWait(server, c, query("waiting")));
    expect(await ask(c, "again")).toBeTypeOf("number");
  });
});
async function limit(statementLimit: number) {
  const params = { id: source };
  const { revision } = await a.ok(datasourceRoutes.get, { params });
  await a.ok(datasourceRoutes.update, { params, body: { statementLimit, revision } });
}

describe("a run’s wait budget", { timeout: 60_000 }, () => {
  it.each(["question", "download", "card", "field-values", "parameter-values", "public"] as const)(
    "keeps only unspent waiting time for a %s",
    async (kind) => {
      await limit(1);
      const { services } = server;
      const { gate, limits } = services.pipeline;
      const signal = new AbortController().signal;
      const uid = (await a.me()).user.id;
      const subject = await loadUserSubject(services.db, uid, null);
      if (!subject) throw new Error("Missing person");
      const q = query("budget");
      const { id } = await a.ok(dashboardRoutes.create, {
        body: { name: "Budget", collectionId: ROOT_COLLECTION_ID },
      });
      const { cardId } = await addOwnedQuestion(a, id, { name: "Budget", query: q });
      await sharing(a);
      const link = await makeLink(a, { kind: "dashboard", id });
      const guest = server.client();
      const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
      const run = async () => {
        if (kind === "public") return answer(guest, link, publicationId, cardId);
        if (kind === "download") {
          const file = await rawRequest(server, a, runRoutes.downloadAdHoc, {
            body: { query: q, format: "csv" },
          });
          expect(file.status).toBe(200);
          return file.text();
        }
        if (kind === "card")
          return runEvents(a, runRoutes.dashboard, { params: { id }, body: { cardIds: [cardId] } });
        return runQuery(
          {
            services,
            subject,
            scope: scopeFor(services, accessFor(services, subject)),
            signal,
            now: server.clock.now().getTime(),
          },
          { kind, origin: "composed", source: { type: "query", query: q } },
        );
      };
      const first = await gate.enter(
        { userId: "first", source: { id: source, limit: 1 }, workClass: "question" },
        { signal },
      );
      const enter = gate.enter.bind(gate);
      const left: number[] = [];
      const spy = vi.spyOn(gate, "enter").mockImplementation(async (admission, opts) => {
        // Spend part of the turn before the source queue sees the run.
        vi.advanceTimersByTime(250);
        const place = await enter(admission, opts);
        left.push(place.turns.left);
        return place;
      });
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const work = run();
        await inRounds(
          () => gate.waiting(`source:${source}`),
          (n) => n === 1,
          "No first wait",
        );
        vi.advanceTimersByTime(limits.queueWaitMs - 1250);
        first();
        await work;
        expect(left).toEqual([1000]);
      } finally {
        first();
        spy.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});

async function observedQuery(signal: AbortSignal, states: string[]) {
  const { services } = server;
  const uid = (await a.me()).user.id;
  const subject = await loadUserSubject(services.db, uid, null);
  if (!subject) throw new Error("Missing person");
  return runQuery(
    {
      services,
      subject,
      scope: scopeFor(services, accessFor(services, subject)),
      signal,
      now: server.clock.now().getTime(),
      progress: (x) => states.push(x),
    },
    {
      kind: "ad-hoc",
      origin: "composed",
      source: { type: "query", query: query("wait_after_room") },
    },
  );
}

it("reports waiting again while a running statement needs more room", async () => {
  const { memory, limits } = server.services.pipeline;
  const signal = new AbortController().signal;
  // A first grant smaller than the one row, with all other room already taken.
  const earlier = await memory.reserve("earlier", limits.heldResultBytes - 1, signal);
  const grant = vi
    .spyOn(memory, "firstPlace")
    .mockImplementation((person, _, arrival) => memory.place(person, 1, arrival));
  const states: string[] = [];
  const pending = observedQuery(signal, states);
  try {
    await inRounds(
      () => memory.growing,
      (n) => n === 1,
      "No growth wait",
    );
    expect(states).toEqual(["waiting", "running", "waiting"]);
  } finally {
    earlier.release();
    grant.mockRestore();
    await pending;
  }
  expect(states).toEqual(["waiting", "running", "waiting", "running", "waiting"]);
});

it("reports waiting for room and again at the source until the engine starts", async () => {
  await limit(1);
  const { memory, gate, limits } = server.services.pipeline;
  const signal = new AbortController().signal;
  const all = await memory.reserve("earlier", limits.heldResultBytes, signal);
  const states: string[] = [];
  const requests = channel("novi.engine.request");
  const notice = (event: unknown) => {
    if ((event as { method: string }).method === "run") states.push("sent");
  };
  requests.subscribe(notice);
  const pending = observedQuery(signal, states);
  let second: (() => void) | undefined;
  try {
    await inRounds(
      () => memory.waiting,
      (n) => n === 1,
      "No first room wait",
    );
    expect.soft(states).toEqual(["waiting"]);
    second = await gate.enter(
      { source: { id: source, limit: 1 }, userId: "other", workClass: "question" },
      { signal },
    );
    all.release();
    await inRounds(
      () => gate.waiting(`source:${source}`),
      (n) => n === 1,
      "No place wait",
    );
    expect(states).toEqual(["waiting"]);
  } finally {
    all.release();
    second?.();
    await pending.finally(() => requests.unsubscribe(notice));
  }
  expect(states).toEqual(["waiting", "sent", "running", "waiting"]);
});

function held(client: TestClient, marker: string) {
  const hold = holds.hold({ at: "rows", text: new RegExp(marker) });
  return { ...hold, result: ask(client, marker) };
}

describe("taking a source place again", { timeout: 60_000 }, () => {
  it("rechecks an outstanding grant before dispatch when a lower limit is saved", async () => {
    await limit(3);
    const { gate } = server.services.pipeline;
    const key = `source:${source}`;
    const blocker = held(b, "still_running");
    const delayed = holds.hold({ at: "statement", text: /not_yet_sent/ });
    const before = holds.seen.started;
    const notSent = held(c, "not_yet_sent");
    try {
      await Promise.all([blocker.reached, delayed.reached]);
      expect(gate.running(key)).toBe(2);
      await limit(1);
      delayed.release();
      await inRounds(
        () => gate.waiting(key) === 1 || holds.seen.started === before + 2,
        Boolean,
        "No dispatch decision",
      );
      expect(holds.seen.started - before).toBe(1);
      expect(gate.waiting(key)).toBe(1);
      blocker.release();
      await notSent.reached;
    } finally {
      delayed.release();
      blocker.release();
      notSent.release();
      await Promise.all([blocker.result, notSent.result]);
    }
  });

  it("applies a lowered limit to both readers returning from room and wakes on a raise", async () => {
    const { gate, limits, memory } = server.services.pipeline;
    const key = `source:${source}`;
    await limit(3);
    const block = await memory.reserve(null, limits.heldResultBytes, new AbortController().signal);
    const readers = [held(b, "before_one"), held(c, "before_two")];
    let started = 0;
    const both = Promise.all(
      readers.map(async (item) => {
        await item.reached;
        started++;
      }),
    );
    try {
      await inRounds(
        () => memory.waiting,
        (n) => n === 2,
        "Both should wait for room",
      );
      expect(gate.running(key)).toBe(0);
      await limit(1);
      block.release();
      await inRounds(
        () => started + gate.waiting(key),
        (n) => n === 2,
        "No admission decision",
      );
      expect([started, gate.running(key), gate.waiting(key)]).toEqual([1, 1, 1]);
      await limit(2);
      await both;
      expect(gate.running(key)).toBe(2);
    } finally {
      block.release();
      for (const reader of readers) reader.release();
      await Promise.all(readers.map((reader) => reader.result));
    }
    expect(gate.running(key) + gate.waiting(key)).toBe(0);
  });

  it.each(["ordinary", "apart", "pool"] as const)(
    "admits the oldest eligible reader on the first release with later %s arrivals",
    async (kind) => {
      const pool = kind === "pool";
      await limit(pool ? 5 : 3);
      if (!pool)
        await beside([b, c], async () => {
          expect(await ask(a, "restart_marker")).toBe("restarted");
        });
      else expect(await ask(a, "restart_marker")).toBe("restarted");
      const later =
        kind === "ordinary"
          ? d
          : pool
            ? a
            : await server.addUser(a, { name: "Elsa", email: "elsa@example.com" });
      if (kind === "apart") expect(await ask(later, "restart_marker")).toBe("restarted");
      const { gate } = server.services.pipeline;
      const key = `source:${source}`;
      const all: ReturnType<typeof held>[] = [];
      const hold = (client: TestClient, id: string) => {
        const item = held(client, id);
        all.push(item);
        return item;
      };
      const first = hold(pool ? a : b, "first_reader");
      hold(c, "second_reader");
      if (pool) {
        hold(b, "third_reader");
        hold(b, "fourth_reader");
      }
      try {
        await Promise.all(all.map((h) => h.reached));
        const who = pool ? d : a;
        const id = (await who.me()).user.id;
        const old = hold(who, "oldest");
        await inRounds(
          () => gate.running(`user:${id}`) === 1 && gate.running(key) === (pool ? 4 : 2),
          Boolean,
          "No returned place",
        );
        if (pool) await limit(4);
        else await hold(d, "spare_place").reached;
        const next = hold(later, "newcomer");
        await inRounds(
          () => gate.waiting(key),
          (n) => n === 1,
          "No later arrival",
        );
        first.release();
        await first.result;
        expect(
          await Promise.race([
            old.reached.then(() => "oldest"),
            next.reached.then(() => "newcomer"),
          ]),
        ).toBe("oldest");
        expect(gate.waiting(key)).toBe(1);
      } finally {
        for (const h of all) h.release();
        await Promise.all(all.map((h) => h.result));
      }
      expect(gate.running(key) + gate.waiting(key)).toBe(0);
    },
  );
});
