import { type ResultSet, resultRows } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { executionWaiters, sharedExecutions } from "../src/db/schema.ts";
import { STOP_DRAIN_MS } from "../src/pipeline/pipeline.ts";
import {
  type Cluster,
  type ClusterOptions,
  ON_POSTGRES,
  POSTGRES_URL,
  startCluster,
} from "./support/cluster.ts";
import { nearExpiry, open, run } from "./support/cluster-runs.ts";
import { counting, opening, waitFor } from "./support/waiting.ts";

/**
 * Several servers on one application database, against one slow data
 * source that counts what it receives: a statement runs once across
 * servers, a source's limit holds for the installation however many
 * servers come and go, a server that dies does not leave its waiters
 * unanswered, cancelling reaches the statement only when nobody waits on
 * it anywhere, kept results never cross row policies, and an entry about
 * to expire is computed again once while it is still served.
 *
 * Every test runs on PGlite, where the servers learn of others' work by
 * polling unless a test gives them a signal bus in the process, and again
 * on the PostgreSQL server of the run, with `LISTEN`, where there is one
 * (`support/cluster.ts`).
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
});

/** A deterministic order of servers, so each statement's runs land on several of them. */
function serverOf(index: number, servers: number): number {
  return (index * 7 + Math.floor(index / 3)) % servers;
}

const ON = [
  { kind: "pglite" as const, title: "on PGlite" },
  {
    kind: "postgres" as const,
    title: ON_POSTGRES,
  },
];

for (const { kind, title } of ON) {
  /** A cluster on this block's database. */
  const start = (options: ClusterOptions) => startCluster({ ...options, database: kind });
  describe.skipIf(kind === "postgres" && POSTGRES_URL === null)(title, () => {
    describe("one warehouse behind three servers", () => {
      it.each([
        { signals: "none" as const, how: "looking on their own" },
        { signals: "bus" as const, how: "signalled" },
      ])(
        "runs 30 distinct statements once for 200 runs, never more than its limit at a time, $how",
        async ({ signals }) => {
          const LIMIT = 5;
          cluster = await start({
            servers: 3,
            statementLimit: LIMIT,
            delayMs: 150,
            signals,
            // However long a busy machine takes to gather the 200 runs, no claim's lease lapses
            // and no run waits out its turn meanwhile: each statement then runs once.
            timing: { leaseMs: 120_000 },
            runLimits: {
              perUser: 50,
              userQueueLength: 100,
              queueLength: 100,
              queueWaitMs: 240_000,
            },
          });
          const on = cluster;
          const executedBy = on.servers.map(() => 0);
          on.servers.forEach((server, index) => {
            server.novi.services.pipeline.hooks.add("afterExecute", (view) => {
              if (!view.cacheHit) executedBy[index] = (executedBy[index] ?? 0) + 1;
              return undefined;
            });
          });
          // Every statement waits until all 200 runs are waiting on one: then each starts once.
          const gate = opening();
          on.source.hold = () => gate.promise;
          const peaks = on.servers.map(() => 0);
          const sampler = setInterval(() => {
            on.servers.forEach((server, index) => {
              peaks[index] = Math.max(peaks[index] ?? 0, server.novi.services.pipeline.memory.held);
            });
          }, 5);
          /** Statements claimed and not yet finished, on every server. */
          const claimed = async () => {
            const rows = rowsOf(
              await on.db.execute(
                sql`select count(*)::int as n from ${sharedExecutions} where finished_at is null`,
              ),
            );
            return Number(rows[0]?.n);
          };
          // Whichever server claims a statement first runs it, and a busy machine would decide
          // which. So each statement's first run is sent to a server chosen here, ten to each,
          // and the other runs once all thirty are claimed.
          const firsts = Array.from({ length: 30 }, (_, index) =>
            run(on, index % 3, "analyst", on.native(`select ${index} as n`)),
          );
          await waitFor(async () => (await claimed()) === 30);
          const runs = [
            ...firsts,
            ...Array.from({ length: 170 }, (_, at) =>
              run(on, serverOf(30 + at, 3), "analyst", on.native(`select ${at % 30} as n`)),
            ),
          ];
          const waiting = () =>
            on.servers.reduce(
              (sum, server) => sum + server.novi.services.pipeline.executions.waiters,
              0,
            );
          let settled = 0;
          for (const answer of runs) void answer.finally(() => settled++);
          await waitFor(() => waiting() + settled >= 200);
          gate.open();
          const answers = await Promise.all(runs);
          expect(
            answers.filter((answer) => answer.error !== null).map((answer) => answer.error),
          ).toEqual([]);
          clearInterval(sampler);
          expect(answers.filter((answer) => answer.result !== null)).toHaveLength(200);
          expect(on.source.received).toHaveLength(30);
          expect(new Set(on.source.received.map((statement) => statement.text)).size).toBe(30);
          expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
          expect(on.source.peak).toBe(LIMIT);
          // Each run read its own statement's answer.
          for (const [index, answer] of answers.entries()) {
            const statement = on.source.received.findIndex(
              (s) => s.text === `select ${index % 30} as n`,
            );
            expect(String(resultRows(answer.result as ResultSet)[0]?.c0)).toMatch(
              new RegExp(`^${statement + 1}:`),
            );
          }
          const budget = on.servers[0]?.novi.services.pipeline.limits.heldResultBytes ?? 0;
          for (const peak of peaks) expect(peak).toBeLessThanOrEqual(budget);
          // Each server ran the statements it claimed, and the runs of each shared the others'.
          expect(executedBy).toEqual([10, 10, 10]);
          console.info(
            `200 runs, 30 statements, servers ${signals === "bus" ? "signalled" : "polling"}: the source received ${on.source.received.length}, at most ${on.source.peak} at once (limit ${LIMIT}); servers executed ${executedBy.join(", ")}; result memory held at most ${peaks.join(", ")} bytes per server (budget ${budget}).`,
          );
        },
      );

      it("keeps the limit while servers join and leave", async () => {
        const LIMIT = 4;
        cluster = await start({
          servers: 2,
          statementLimit: LIMIT,
          delayMs: 60,
          timing: { leaseMs: 60_000 },
          runLimits: { perUser: 50, userQueueLength: 200, queueLength: 200, queueWaitMs: 60_000 },
        });
        const on = cluster;
        let next = 0;
        let stopping = false;
        const answered: { server: number; ok: boolean }[] = [];
        const load = async () => {
          while (!stopping) {
            const index = next++;
            const live = on.servers
              .map((server, at) => (server.dead ? -1 : at))
              .filter((at) => at >= 0);
            const server = live[index % live.length] as number;
            const answer = await run(
              on,
              server,
              "analyst",
              on.native(`select ${index} as n`),
            ).catch(() => ({ result: null, error: null }));
            answered.push({ server, ok: answer.result !== null });
          }
        };
        const workers = Array.from({ length: 24 }, load);
        // Each change once ten more statements ran, however fast the machine runs them.
        const tenMore = async () => {
          const at = on.source.received.length;
          await waitFor(() => on.source.received.length >= at + 10);
        };
        await tenMore();
        const third = await on.add();
        await tenMore();
        await on.retire(0);
        await tenMore();
        await on.add();
        await tenMore();
        await on.retire(third);
        await tenMore();
        stopping = true;
        await Promise.all(workers);
        expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
        expect(on.source.received.length).toBeGreaterThanOrEqual(50);
        // Runs on a server that stopped while they ran end with it; every other run is answered.
        const failed = answered.filter((entry) => !entry.ok);
        for (const entry of failed) expect(on.servers[entry.server]?.dead).toBe(true);
        console.info(
          `Servers joining and leaving: ${on.source.received.length} statements, at most ${on.source.peak} at once (limit ${LIMIT}); ${answered.length - failed.length} of ${answered.length} runs answered, the rest on the two servers that stopped.`,
        );
      });

      it("answers the waiters of a server that died with a second execution after its lease", async () => {
        cluster = await start({ servers: 3, statementLimit: 5, delayMs: 50 });
        const on = cluster;
        const query = on.native("select 'slow' as n");
        // The first execution never ends on its own: its server dies holding it.
        let first = true;
        on.source.hold = () => {
          if (!first) return null;
          first = false;
          return new Promise<void>(() => {});
        };
        const starter = run(on, 0, "analyst", query);
        await waitFor(() => on.source.received.length === 1);
        const waiters = [run(on, 1, "analyst", query), run(on, 2, "analyst", query)];
        await waitFor(
          () =>
            (on.servers[1]?.novi.services.pipeline.executions.waiters ?? 0) === 1 &&
            (on.servers[2]?.novi.services.pipeline.executions.waiters ?? 0) === 1,
        );
        const killedAt = Date.now();
        await on.kill(0);
        const answers = await Promise.all(waiters);
        const after = Date.now() - killedAt;
        for (const answer of answers) expect(answer.result?.rowCount).toBe(1);
        expect(on.source.received).toHaveLength(2);
        // Not before its lease could have lapsed, which is at most one lease after its last heartbeat.
        expect(after).toBeGreaterThanOrEqual(1_000);
        void starter.catch(() => {});
        console.info(
          `A runner that died: its waiters were answered by a second execution ${after} ms after it died (lease 2,000 ms).`,
        );
      });
    });

    describe("a server that stops with a run in flight", () => {
      it("cancels it, gives back its claim, places, and row, and another server runs the statement", async () => {
        cluster = await start({ servers: 2, statementLimit: 2, delayMs: 20, signals: "bus" });
        const on = cluster;
        const query = on.native("select 'in flight' as n");
        const first = opening();
        let held = false;
        on.source.hold = () => {
          if (held) return null;
          held = true;
          return first.promise;
        };
        const starter = run(on, 0, "analyst", query);
        await waitFor(() => on.source.running === 1);
        const waiter = run(on, 1, "admin", query);
        await waitFor(() => (on.servers[1]?.novi.services.pipeline.executions.waiters ?? 0) === 1);
        const id = on.servers[0]?.novi.services.membership?.id as string;
        // The statement never ends by itself: its server cancels it, and gives its place back as it
        // ends, well before it would stop waiting for it.
        const rounds = counting(100);
        await on.retire(0);
        expect(rounds()).toBeLessThan((STOP_DRAIN_MS + 2_000) / 100);
        expect(on.source.cancelled).toBe(1);
        expect(
          on.servers[0]?.logs.lines.filter((line) =>
            String(line.msg).startsWith("A stopping server gave back its places"),
          ),
        ).toEqual([]);
        expect((await starter).error?.code).toBe("query-cancelled");
        // The other server's run claimed the statement and ran it.
        const answer = await waiter;
        expect(answer.error).toBeNull();
        expect(on.source.received).toHaveLength(2);
        expect(on.source.cancelled).toBe(1);
        const left = rowsOf(
          await on.db.execute(sql`
            select (select count(*)::int from servers where id = ${id}) as servers,
                   (select count(*)::int from source_shares where server_id = ${id}) as shares,
                   (select count(*)::int from shared_executions where server_id = ${id}
                      and status in ('waiting', 'running')) as claims`),
        )[0];
        expect(left).toEqual({ servers: 0, shares: 0, claims: 0 });
        first.open();
      });
    });

    describe("cancelling a statement shared across servers", () => {
      it.each([
        { signals: "none" as const, how: "looking on their own" },
        { signals: "bus" as const, how: "signalled" },
      ])(
        "goes on while anyone waits anywhere, and stops when the last one leaves, $how",
        async ({ signals }) => {
          cluster = await start({ servers: 2, statementLimit: 5, delayMs: 50, signals });
          const on = cluster;
          const query = on.native("select 'shared' as n");
          const released = opening();
          on.source.hold = () => released.promise;
          const starter = await open(on, 0, "analyst", query);
          await waitFor(() => on.source.running === 1);
          const elsewhere = await open(on, 1, "admin", query);
          // Waiting where the runner's server looks: in the database, not only in its server.
          await waitFor(
            async () =>
              (on.servers[1]?.novi.services.pipeline.executions.waiters ?? 0) === 1 &&
              (await on.db.select().from(executionWaiters)).length === 1,
          );
          // The run that started it leaves: a run on the other server still waits.
          await starter.cancel();
          await new Promise((resolve) => setTimeout(resolve, 400));
          expect(on.source.cancelled).toBe(0);
          expect(on.source.running).toBe(1);
          // The last one leaves: the statement is cancelled.
          await elsewhere.cancel();
          await waitFor(() => on.source.cancelled === 1);
          expect(on.source.received).toHaveLength(1);
          released.open();
        },
      );
    });

    describe("kept results across servers", () => {
      it("are never served to someone whose row policy differs", async () => {
        cluster = await start({
          servers: 3,
          statementLimit: 5,
          delayMs: 20,
          cacheTtlSeconds: 300,
        });
        const on = cluster;
        const question = on.byRegion();
        const emea = await run(on, 0, "emea", question);
        const apac = await run(on, 1, "apac", question);
        const emeaAgain = await run(on, 2, "emea", question);
        const apacAgain = await run(on, 0, "apac", question);
        const everyone = await run(on, 1, "admin", question);
        const rowsOf = (answer: { result: ResultSet | null }) =>
          JSON.stringify(resultRows(answer.result as ResultSet));
        expect(rowsOf(emea)).toContain("EMEA");
        expect(rowsOf(apac)).toContain("APAC");
        expect(rowsOf(apac)).not.toContain("EMEA");
        expect(emea.result?.fromCache).toBe(false);
        expect(apac.result?.fromCache).toBe(false);
        // The same person on another server reads the kept result, with their own rows.
        expect(emeaAgain.result?.fromCache).toBe(true);
        expect(rowsOf(emeaAgain)).toBe(rowsOf(emea));
        expect(apacAgain.result?.fromCache).toBe(true);
        expect(rowsOf(apacAgain)).toBe(rowsOf(apac));
        // Someone without a policy has a statement of their own.
        expect(everyone.result?.fromCache).toBe(false);
        expect(rowsOf(everyone)).not.toContain("EMEA");
        expect(on.source.received).toHaveLength(3);
      });

      it("are replaced for every server by a refresh", async () => {
        cluster = await start({
          servers: 3,
          statementLimit: 5,
          delayMs: 20,
          cacheTtlSeconds: 300,
        });
        const on = cluster;
        const query = on.native("select 'kept' as n");
        const first = await run(on, 0, "analyst", query);
        expect(first.result?.fromCache).toBe(false);
        const read = await run(on, 1, "analyst", query);
        expect(read.result?.fromCache).toBe(true);
        // Server 0 keeps it in memory; a refresh on server 2 replaces it for everyone.
        expect((await run(on, 0, "analyst", query)).result?.computedAt).toBe(
          read.result?.computedAt,
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        const fresh = await run(on, 2, "analyst", query, true);
        expect(fresh.result?.fromCache).toBe(false);
        const after = await run(on, 0, "analyst", query);
        expect(after.result?.fromCache).toBe(true);
        expect(after.result?.computedAt).not.toBe(read.result?.computedAt);
        expect(on.source.received).toHaveLength(2);
      });

      // A lifetime of ten minutes is recomputed in its last minute; one of nine seconds in its
      // last second, though a tenth of it is less.
      it.each([
        { cacheTtlSeconds: 600, leftMs: 30_000 },
        { cacheTtlSeconds: 9, leftMs: 950 },
      ])(
        "are computed again once, by one server, while still served when about to expire, kept for $cacheTtlSeconds s",
        async ({ cacheTtlSeconds, leftMs }) => {
          cluster = await start({
            servers: 3,
            statementLimit: 5,
            delayMs: 100,
            cacheTtlSeconds,
          });
          const on = cluster;
          const query = on.native("select 'busy card' as n");
          const first = await run(on, 0, "analyst", query);
          expect(on.source.received).toHaveLength(1);
          // Into the refresh window: everyone is served the kept result, and one refresh runs.
          await nearExpiry(on, leftMs);
          const during = await Promise.all(
            Array.from({ length: 30 }, (_, index) => run(on, index % 3, "analyst", query)),
          );
          for (const answer of during) expect(answer.result?.fromCache).toBe(true);
          await waitFor(() => on.source.received.length === 2 && on.source.running === 0);
          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(on.source.received).toHaveLength(2);
          const later = await run(on, 1, "analyst", query);
          expect(later.result?.computedAt).not.toBe(first.result?.computedAt);
          expect(on.source.received).toHaveLength(2);
        },
      );
    });
  });
}
