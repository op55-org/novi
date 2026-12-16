import { EngineInterrupted, EngineRestarted } from "@novi/connectors";
import {
  NoviError,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runEventSchema,
  visitorRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { rowsOf } from "../src/db/database.ts";
import { sharedExecutions } from "../src/db/schema.ts";
import { loadUserSubject, systemSubject } from "../src/identity/subject.ts";
import { runQuery } from "../src/pipeline/run.ts";
import { scopeFor } from "../src/pipeline/scope.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { opening, run, sleep, waitFor } from "./support/cluster-runs.ts";
import { inRounds } from "./support/held.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { TestClient } from "./support/server.ts";

/**
 * Whose a shared execution is, and what its claim may do: a run refused
 * for a reason of its own ends alone, a refresh decides its claim before
 * anything joins it, a result is stored only while its claim holds, a
 * claim's lease lapses for a server that is up, and its deadline moves
 * with the run's.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

it.each(CLUSTER_DATABASES)(
  "keeps a visitor and a local joiner in step through a remote run and a local read (%s)",
  { timeout: 60_000 },
  async (database) => {
    const heartbeatMs = 60_001;
    const on = await startCluster({
      database,
      servers: 2,
      statementLimit: 2,
      delayMs: 1,
      timing: { pollMs: 50, fastPollMs: 50 },
      runLimits: { heartbeatMs },
    });
    cluster = on;
    const admin = on.client(0, "admin");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        collectionId: ROOT_COLLECTION_ID,
        name: "Visits",
        query: on.byRegion(),
      },
    });
    await sharing(admin);
    const link = await makeLink(admin, { kind: "question", id });
    const [starter, reader] = on.servers;
    if (!starter || !reader) throw new Error("Missing server.");
    const first = new TestClient(starter.novi);
    const second = new TestClient(reader.novi);
    const page = await first.ok(visitorRoutes.page, {}, link.options);
    const input = {
      body: {
        publicationId: page.publicationId,
        cardId: page.cards[0]?.id ?? "",
        parameters: {},
      },
    };
    const { memory, limits, claims, executions } = reader.novi.services.pipeline;
    if (!claims) throw new Error("Missing claims.");
    const held = await memory.reserve(null, limits.heldResultBytes, new AbortController().signal);
    const block = opening();
    const running = opening();
    const wait = claims.wait.bind(claims);
    const watching = vi.spyOn(claims, "wait").mockImplementation((key, waiter) =>
      wait(key, {
        ...waiter,
        onState(state, paused) {
          waiter.onState?.(state, paused);
          if (state === "running") running.open();
        },
      }),
    );
    const timers = vi.spyOn(globalThis, "setInterval");
    const beat = () => {
      for (const [tick, ms] of timers.mock.calls) {
        if (ms === heartbeatMs && typeof tick === "function") tick();
      }
    };
    on.source.hold = () => block.promise;
    const count = on.source.received.length;
    const work = [first.call(visitorRoutes.run, input, link.options)];
    try {
      await inRounds(
        () => on.source.running,
        (n) => n === 1,
        "No visitor's statement",
      );
      work.push(second.call(visitorRoutes.run, input, link.options));
      await Promise.race([running.promise, ...work]);
      work.push(second.call(visitorRoutes.run, input, link.options));
      await inRounds(
        () => executions.waiters,
        (n) => n === 2,
        "No joiner",
      );
      beat();
      block.open();
      await inRounds(
        () => memory.waiting,
        (n) => n === 1,
        "No read of the remote result",
      );
      expect(on.source.running).toBe(0);
      beat();
      held.release();
      const answers = await Promise.all(work);
      for (const response of answers.slice(1)) {
        const events = String(response.body)
          .trim()
          .split("\n")
          .map((line) => runEventSchema.parse(JSON.parse(line)));
        expect(events.some((event) => event.type === "result")).toBe(true);
        expect(
          events.filter((event) => event.type === "heartbeat").map((event) => event.state),
        ).toEqual(["running", "waiting"]);
      }
      expect(on.source.received.length - count).toBe(1);
    } finally {
      timers.mockRestore();
      watching.mockRestore();
      held.release();
      block.open();
      await Promise.allSettled(work);
    }
  },
);

it.each(CLUSTER_DATABASES)(
  "reports waiting for room to read another server's finished result (%s)",
  { timeout: 60_000 },
  async (database) => {
    cluster = await startCluster({
      database,
      servers: 2,
      statementLimit: 2,
      timing: { pollMs: 50, fastPollMs: 50 },
      runLimits: { heldResultBytes: 4096, maxResultBytes: 2048 },
    });
    const on = cluster;
    const services = on.servers[1]?.novi.services;
    if (!services) throw new Error("Missing reader.");
    const { memory, limits } = services.pipeline;
    const signal = new AbortController().signal;
    const subject = await loadUserSubject(
      services.db,
      (await on.client(1, "analyst").me()).user.id,
      null,
    );
    if (!subject) throw new Error("Missing person.");
    const held = await memory.reserve("earlier", limits.heldResultBytes, signal);
    const states: string[] = [];
    const query = on.native("SELECT 1 AS n");
    const block = opening();
    on.source.hold = () => block.promise;
    const first = run(on, 0, "admin", query);
    let later: ReturnType<typeof runQuery> | undefined;
    try {
      await inRounds(
        () => on.source.running,
        (n) => n === 1,
        "No starter",
      );
      later = runQuery(
        {
          services,
          subject,
          signal,
          scope: scopeFor(services, accessFor(services, subject)),
          now: services.clock.now().getTime(),
          progress: (state) => states.push(state),
        },
        { kind: "ad-hoc", origin: "composed", source: { type: "query", query } },
      );
      await inRounds(
        () => states.at(-1),
        (state) => state === "running",
        "Never saw the remote run",
      );
      block.open();
      expect((await first).error).toBeNull();
      await inRounds(
        () => memory.waiting,
        (n) => n === 1,
        "No room wait",
      );
      expect(on.source.running).toBe(0);
      expect(on.source.received).toHaveLength(1);
      expect(states.at(-1)).toBe("waiting");
      held.release();
      expect((await later).rowCount).toBeGreaterThan(0);
      expect(memory.held).toBe(0);
    } finally {
      block.open();
      held.release();
      await Promise.allSettled([first, later]);
    }
  },
);

it.each(CLUSTER_DATABASES)(
  "reports a queue on the other server independently of whether its clock is paused (%s)",
  {
    timeout: 60_000,
  },
  async (database) => {
    cluster = await startCluster({ database, servers: 2, statementLimit: 2 });
    const [here, there] = cluster.servers.map((server) => server.novi.services.pipeline.claims);
    if (!here || !there) throw new Error("No claims.");
    const deadline = Date.now() + 60_000;
    const key = "a run giving back its turn";
    const claim = await here.claim(key, cluster.datasourceId, deadline);
    if (!claim) throw new Error("No claim.");
    const states: string[] = [];
    const pending = there.wait(key, {
      deadline,
      signal: new AbortController().signal,
      onState: (state, paused) => states.push(`${state} ${paused}`),
    });
    try {
      await waitFor(() => states.length === 1);
      expect(states.at(-1)).toBe("waiting true");
      await claim.running(deadline, "waiting");
      await waitFor(() => states.length === 2);
      expect(states.at(-1)).toBe("waiting false");
      await claim.running(deadline);
      await waitFor(() => states.length === 3);
      expect(states.at(-1)).toBe("running false");
      await claim.waiting();
      await waitFor(() => states.length === 4);
      expect(states.at(-1)).toBe("waiting true");
    } finally {
      await claim.abandon();
      await pending;
    }
  },
);

it.each(CLUSTER_DATABASES)(
  "preserves engine failures for another server reviewing SQL (%s)",
  {
    timeout: 60_000,
  },
  async (database) => {
    cluster = await startCluster({ database, servers: 2, statementLimit: 2 });
    const [here, there] = cluster.servers.map((server) => server.novi.services.pipeline.claims);
    if (!here || !there) throw new Error("No claims.");
    const key = "SQL under review";
    for (const error of [
      new EngineRestarted(),
      new EngineInterrupted(),
      new NoviError("query-failed", "Bad SQL"),
    ]) {
      const deadline = Date.now() + 60_000;
      const claim = await here.claim(key, cluster.datasourceId, deadline);
      if (!claim) throw new Error("No claim.");
      const waiting = there.wait(key, { deadline, signal: new AbortController().signal });
      await claim.failed(error);
      const outcome = await waiting;
      if (outcome.type !== "failed") throw new Error("The waiter missed the failure.");
      expect(outcome.error.constructor).toBe(error.constructor);
      expect(outcome.error.toBody()).toEqual(error.toBody());
    }
  },
);

describe("a run refused for a reason of its own", () => {
  it("is refused alone; the runs sharing its statement are answered", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 10,
      runLimits: { perUser: 1, queueWaitMs: 1_500 },
    });
    const on = cluster;
    const slow = opening();
    on.source.hold = (text) => (text.includes("'mine'") ? slow.promise : null);
    // The analyst's one place is taken by a slow statement of their own.
    const mine = run(on, 0, "analyst", on.native("select 'mine' as n"));
    await waitFor(() => on.source.running === 1);
    // The analyst asks for a card everyone looks at: it waits for the analyst's place.
    const theirs = run(on, 0, "analyst", on.native("select 'popular card' as n"));
    await sleep(100);
    // An administrator, with every place of their own free, asks for it on both servers.
    const adminHere = run(on, 0, "admin", on.native("select 'popular card' as n"));
    const adminThere = run(on, 1, "admin", on.native("select 'popular card' as n"));
    const [analyst, here, there] = await Promise.all([theirs, adminHere, adminThere]);
    slow.open();
    await mine;
    expect(analyst.error?.code).toBe("rate-limited");
    expect(analyst.error?.message).toContain("You already have 1 queries running");
    expect(here.error).toBeNull();
    expect(there.error).toBeNull();
    const popular = on.source.received.filter((statement) => statement.text.includes("popular"));
    expect(popular).toHaveLength(1);
  });
});

describe("a refresh in the background", () => {
  it("fails nobody who joined it when another server computes the statement", {
    timeout: 60_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 10,
      cacheTtlSeconds: 2,
    });
    const on = cluster;
    const query = on.native("select 'busy card' as n");
    expect((await run(on, 0, "analyst", query)).error).toBeNull();
    // Into the entry's last second, where a read starts a refresh.
    await sleep(1_150);
    // Server 1 computes it again (someone pressed Refresh there), slowly.
    const elsewhere = opening();
    on.source.hold = () => elsewhere.promise;
    const refreshThere = run(on, 1, "analyst", query, true);
    await waitFor(() => on.source.running === 1);
    // Server 0: a read is served the entry and starts a refresh, held where it asks whether
    // it may claim the statement (a round trip).
    const membership = on.servers[0]?.novi.services.membership as unknown as {
      whenCurrent: (ms: number) => Promise<boolean>;
    };
    const original = membership.whenCurrent;
    const asked = opening();
    const answer = opening();
    let first = true;
    membership.whenCurrent = async (ms: number) => {
      if (first) {
        first = false;
        asked.open();
        await answer.promise;
      }
      return original.call(membership, ms);
    };
    const served = await run(on, 0, "analyst", query);
    await asked.promise;
    // Meanwhile someone on server 0 presses Refresh on the same card.
    const pressed = run(on, 0, "admin", query, true);
    await sleep(50);
    answer.open();
    membership.whenCurrent = original;
    elsewhere.open();
    const answers = await Promise.all([pressed, refreshThere]);
    expect(served.result?.fromCache).toBe(true);
    for (const answered of answers) expect(answered.error).toBeNull();
    const logged = on.servers[0]?.logs.lines.filter((line) => line.level === "error");
    expect(logged).toEqual([]);
  });

  it("takes the class of work of the run that found the entry", { timeout: 30_000 }, async () => {
    cluster = await startCluster({
      servers: 1,
      statementLimit: 5,
      delayMs: 10,
      cacheTtlSeconds: 2,
    });
    const on = cluster;
    const services = on.servers[0]?.novi.services;
    if (!services) throw new Error("No server.");
    const subject = systemSubject("profile");
    const env = () => ({
      services,
      subject,
      scope: scopeFor(services, accessFor(services, subject)),
      signal: new AbortController().signal,
      now: Date.now(),
    });
    const spec = {
      kind: "profile" as const,
      origin: "composed" as const,
      source: { type: "query" as const, query: on.native("select 'sample' as n") },
    };
    await runQuery(env(), spec);
    await sleep(1_150);
    const held = opening();
    on.source.hold = () => held.promise;
    // Served the kept sample; its refresh runs as maintenance, not as a question.
    await runQuery(env(), spec);
    await waitFor(() => on.source.running === 1);
    const gate = services.pipeline.gate;
    expect(gate.running(`source:${on.datasourceId}:maintenance`)).toBe(1);
    expect(gate.running(`source:${on.datasourceId}:question`)).toBe(0);
    held.open();
    await waitFor(() => on.source.running === 0);
  });
});

describe("a claim won after a lookup that missed", () => {
  it("serves what another server kept meanwhile instead of running again", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 30,
      cacheTtlSeconds: 600,
    });
    const on = cluster;
    const query = on.native("select 'card' as n");
    // Server 1's run is held between its lookup and its claim, for one round trip.
    const membership = on.servers[1]?.novi.services.membership as unknown as {
      whenCurrent: (ms: number) => Promise<boolean>;
    };
    const original = membership.whenCurrent;
    const asked = opening();
    const answer = opening();
    membership.whenCurrent = async (ms: number) => {
      asked.open();
      await answer.promise;
      return original.call(membership, ms);
    };
    const second = run(on, 1, "analyst", query);
    await asked.promise;
    // Server 0 runs it and keeps it.
    expect((await run(on, 0, "analyst", query)).error).toBeNull();
    answer.open();
    membership.whenCurrent = original;
    const answered = await second;
    expect(answered.error).toBeNull();
    expect(answered.result?.fromCache).toBe(true);
    expect(on.source.received).toHaveLength(1);
  });
});

describe("a claim whose lease lapses while its server is up", () => {
  it("is taken over, and its runner's late result is kept nowhere", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({
      servers: 3,
      statementLimit: 5,
      delayMs: 20,
      cacheTtlSeconds: 600,
    });
    const on = cluster;
    const query = on.native("select 'taken over' as n");
    const late = opening();
    let first = true;
    on.source.hold = () => {
      if (!first) return null;
      first = false;
      return late.promise;
    };
    const runner = run(on, 0, "analyst", query);
    await waitFor(() => on.source.running === 1);
    // Server 0's heartbeat goes on, but its claims' leases are no longer renewed.
    const renewals = on.servers[0]?.stage.hold((text) =>
      text.startsWith('update "shared_executions" set "lease_expires_at"'),
    );
    await renewals?.reached;
    const waiter = run(on, 1, "admin", query);
    // Its lease lapses: server 1 claims the statement, runs it, and keeps the result.
    await waitFor(() => on.source.received.length === 2, 10_000);
    expect(on.servers[0]?.novi.services.membership?.current).toBe(true);
    expect((await waiter).error).toBeNull();
    const kept = async () =>
      rowsOf(
        await on.db.execute(
          sql`select id, computed_at from stored_results where kind = 'cache' order by computed_at`,
        ),
      );
    const before = await kept();
    expect(before).toHaveLength(1);
    // Server 0's statement ends now: its result goes to its own run, and is stored nowhere.
    late.open();
    const answered = await runner;
    expect(answered.error).toBeNull();
    expect(await kept()).toEqual(before);
    // A third server reads the newer result.
    const third = await run(on, 2, "analyst", query);
    expect(third.result?.fromCache).toBe(true);
    expect(on.source.received).toHaveLength(2);
    renewals?.release();
  });
});

describe("a claim's deadline", () => {
  it("moves with the run's, so its lease outlives the deadline it claimed with", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 5 });
    const on = cluster;
    const claims0 = on.servers[0]?.novi.services.pipeline.claims;
    const claims1 = on.servers[1]?.novi.services.pipeline.claims;
    if (!claims0 || !claims1) throw new Error("No claims.");
    const key = "a statement waiting long for its place";
    const claim = await claims0.claim(key, on.datasourceId, Date.now() + 300);
    if (claim === null) throw new Error("Not claimed.");
    // Its run waited for a place past its first deadline, then runs with the time it has left.
    await sleep(800);
    await claim.running(Date.now() + 10_000);
    // Well past the first deadline and a lease (2 seconds here), it holds the claim.
    await sleep(3_000);
    expect(await claims1.claim(key, on.datasourceId, Date.now() + 10_000)).toBeNull();
    const [row] = await on.db
      .select({ live: sql<boolean>`${sharedExecutions.leaseExpiresAt} > now()` })
      .from(sharedExecutions)
      .where(eq(sharedExecutions.serverId, on.servers[0]?.novi.services.membership?.id as string));
    expect(row?.live).toBe(true);
    await claim.abandon();
  });
});

describe("a server that loses the application database while it runs a claimed statement", () => {
  it("logs what failed by its operation and code alone", { timeout: 60_000 }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 20,
      cacheTtlSeconds: 600,
    });
    const on = cluster;
    const gate = opening();
    on.source.hold = () => gate.promise;
    const answer = run(on, 0, "emea", on.byRegion()).catch(() => null);
    await waitFor(() => on.source.running === 1);
    // Every statement server 0 sends from now fails, as on a connection that is gone.
    await on.kill(0);
    gate.open();
    await answer;
    const named = ["Ending a claimed statement failed.", "Recording a query run failed."];
    const lines = on.servers[0]?.logs.lines ?? [];
    await waitFor(() => named.every((msg) => lines.some((line) => line.msg === msg)));
    const statement = on.source.received[0];
    for (const line of lines.filter((entry) => named.includes(String(entry.msg)))) {
      const error = line.error as Record<string, unknown>;
      expect(Object.keys(error).every((key) => ["name", "code", "operation"].includes(key))).toBe(
        true,
      );
      expect(typeof error.operation).toBe("string");
    }
    // Nothing a server logged tells the statement or its values.
    const logged = JSON.stringify(lines);
    expect(statement).toBeDefined();
    expect(logged).not.toContain(statement?.text);
    // The row policy's value, bound for this person.
    expect(statement?.params).toEqual(["EMEA"]);
    expect(logged).not.toContain("EMEA");
  });
});

describe("a statement a server claims again", () => {
  it("stays its own while its earlier claim of the statement ends late", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({ servers: 1, statementLimit: 2 });
    const on = cluster;
    const claims = on.servers[0]?.novi.services.pipeline.claims;
    if (!claims) throw new Error("No claims on a server of a cluster.");
    const deadline = Date.now() + 60_000;
    const first = await claims.claim("a statement", on.datasourceId, deadline);
    // Its lease lapses (its server was slow), and the server claims the statement again.
    await on.db.update(sharedExecutions).set({ leaseExpiresAt: sql`now() - interval '1 second'` });
    const second = await claims.claim("a statement", on.datasourceId, deadline);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    // The first claim's runner learns only now that its claim was taken over.
    first?.write.lost();
    // Stopping gives up every claim the server holds: the second one too.
    await claims.stop();
    expect(await on.db.select().from(sharedExecutions)).toEqual([]);
  });
});

describe("what a claim's runs learned", () => {
  const rows = (on: Cluster) =>
    on.db
      .select({ status: sharedExecutions.status, reserved: sharedExecutions.reserved })
      .from(sharedExecutions);

  it("is read by the server that claims the statement next, until a claim ends with an outcome", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 2 });
    const on = cluster;
    const claims0 = on.servers[0]?.novi.services.pipeline.claims;
    const claims1 = on.servers[1]?.novi.services.pipeline.claims;
    if (!claims0 || !claims1) throw new Error("No claims.");
    const key = "a statement whose run could not have its room";
    const deadline = Date.now() + 60_000;
    const first = await claims0.claim(key, on.datasourceId, deadline);
    if (first === null) throw new Error("Not claimed.");
    expect(first.reserved).toBe(false);
    await first.learn();
    expect(first.reserved).toBe(true);
    expect(await rows(on)).toEqual([{ status: "waiting", reserved: true }]);
    // While it is held, nobody else has it.
    expect(await claims1.claim(key, on.datasourceId, deadline)).toBeNull();
    // Given up, it is kept for what it learned, and a server waiting on it is told it is free.
    const waiting = claims1.wait(key, { signal: new AbortController().signal, deadline });
    await first.abandon();
    expect(await waiting).toEqual({ type: "free" });
    expect(await rows(on)).toEqual([{ status: "abandoned", reserved: true }]);
    // Its heartbeats renew nothing of a claim it gave up.
    const [before] = await on.db
      .select({ lease: sharedExecutions.leaseExpiresAt })
      .from(sharedExecutions);
    await sleep(900);
    const [after] = await on.db
      .select({ lease: sharedExecutions.leaseExpiresAt })
      .from(sharedExecutions);
    expect(after?.lease).toEqual(before?.lease);
    // The next claim starts from it, on another server, and passes it on when it is given up too.
    const second = await claims1.claim(key, on.datasourceId, deadline);
    if (second === null) throw new Error("Not claimed.");
    expect(second.reserved).toBe(true);
    await second.abandon();
    expect(await rows(on)).toEqual([{ status: "abandoned", reserved: true }]);
    // One that ends with an outcome ends it: the claim after starts with nothing learned.
    const third = await claims0.claim(key, on.datasourceId, deadline);
    if (third === null) throw new Error("Not claimed.");
    expect(third.reserved).toBe(true);
    await third.failed(new NoviError("query-failed", "The statement failed."));
    const fourth = await claims1.claim(key, on.datasourceId, deadline);
    if (fourth === null) throw new Error("Not claimed.");
    expect(fourth.reserved).toBe(false);
    // With nothing learned, a claim given up leaves nothing behind.
    await fourth.abandon();
    expect(await rows(on)).toEqual([]);
    // Nor does one whose statement finished with nobody else waiting, whatever it learned.
    const fifth = await claims0.claim(key, on.datasourceId, deadline);
    await fifth?.learn();
    await fifth?.forget();
    expect(await rows(on)).toEqual([]);
  });

  it("is read from a claim whose lease lapsed, and kept by a server that stops", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 2 });
    const on = cluster;
    const claims0 = on.servers[0]?.novi.services.pipeline.claims;
    const claims1 = on.servers[1]?.novi.services.pipeline.claims;
    if (!claims0 || !claims1) throw new Error("No claims.");
    const key = "a statement whose runner went quiet";
    const deadline = Date.now() + 60_000;
    const first = await claims0.claim(key, on.datasourceId, deadline);
    await first?.learn();
    // Its server goes quiet: the claim lapses as it is, and the server taking it over reads it.
    await on.db.update(sharedExecutions).set({ leaseExpiresAt: sql`now() - interval '1 second'` });
    const second = await claims1.claim(key, on.datasourceId, deadline);
    expect(second?.reserved).toBe(true);
    // The first claim's runner learns only now that its claim was taken over: it changes nothing.
    await first?.abandon();
    expect(await rows(on)).toEqual([{ status: "waiting", reserved: true }]);
    // A server that stops gives up what it holds, and leaves what was learned.
    await claims1.stop();
    expect(await rows(on)).toEqual([{ status: "abandoned", reserved: true }]);
  });
});

describe("a run that waited on another server's statement longer than a run waits for its turn", () => {
  it.each([{ how: "stops" as const }, { how: "dies" as const }])(
    "takes the statement over when its runner $how",
    { timeout: 120_000 },
    async ({ how }) => {
      const QUEUE_WAIT = 1_500;
      cluster = await startCluster({
        servers: 2,
        statementLimit: 5,
        delayMs: 10,
        signals: "bus",
        timing: { heartbeatMs: 200, leaseMs: 1_000, pollMs: 100, fastPollMs: 50 },
        runLimits: { perUser: 50, queueWaitMs: QUEUE_WAIT },
      });
      const on = cluster;
      let opened = false;
      const gates: (() => void)[] = [];
      on.source.hold = () =>
        opened ? null : new Promise<void>((resolve) => void gates.push(resolve));
      const query = on.native("select 'a long report' as n");
      const runner = run(on, 0, "analyst", query).catch(() => null);
      await waitFor(() => on.source.running === 1);
      const waiter = run(on, 1, "admin", query);
      // It waits on server 0's execution longer than a run may wait for its turn.
      await sleep(QUEUE_WAIT + 1_000);
      if (how === "stops") await on.retire(0);
      else await on.kill(0);
      // It claims the statement and runs it itself, or is answered first if it was refused.
      const first = await Promise.race([
        waitFor(() => on.source.received.length === 2, 60_000).then(() => "ran" as const),
        waiter.then(() => "answered" as const),
      ]);
      opened = true;
      for (const open of gates) open();
      const answer = await waiter;
      await runner;
      expect(answer.error).toBeNull();
      expect(first).toBe("ran");
    },
  );
});
