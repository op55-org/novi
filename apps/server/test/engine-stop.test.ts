import { channel } from "node:diagnostics_channel";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as tick } from "node:timers/promises";
import { duckdbDriver, HostGroup } from "@novi/connectors";
import {
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  newId,
  permissionRoutes,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
} from "@novi/core";
import { duckdb } from "@novi/sql";
import { expect, it, vi } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { reportSubject } from "../src/access/subscriptions.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { subscriptionCsv } from "../src/pipeline/download.ts";
import { openDownload, runQuery } from "../src/pipeline/run.ts";
import { scopeFor } from "../src/pipeline/scope.ts";
import { sharing } from "./support/public-links.ts";
import { rawRequest, runResult } from "./support/sample-world.ts";
import { createTestServer } from "./support/server.ts";

// The watchdog and the client's timers are controlled by the test. Let
// the real engine and database answer between checks of their progress.
async function until(ready: () => boolean) {
  for (let round = 0; round < 3000; round++) {
    if (ready()) return;
    await tick(5);
  }
  throw new Error("The run never reached the expected state.");
}

const endings = [
  "oversize value",
  "report CSV",
  "report answer",
  "SQL review",
  "row limit",
  "byte limit",
  "reader return",
  "client leaves",
  "stall",
  "time limit",
  "person stops",
  "server stops",
] as const;

it.each(endings.flatMap((ending) => [false, true].map((exit) => ({ ending, exit }))))(
  "keeps the starter through a DuckDB stop ($ending, exit $exit)",
  { timeout: 60_000 },
  async ({ ending, exit }) => {
    const folder = mkdtempSync(join(tmpdir(), "novi-stop-"));
    const settings = { dataFiles: join(folder, "numbers.csv"), memoryLimitMb: 128 };
    writeFileSync(settings.dataFiles, "n\n1\n");
    const server = await createTestServer({
      engines: [{ driver: duckdbDriver(), dialect: duckdb }],
      runLimits: {
        maxRows: 1,
        downloadMaxRowBytes:
          ending === "oversize value" || ending === "report CSV" ? 16 : 1024 * 1024,
        downloadMaxBytes: ending === "byte limit" ? 8 : 1024 * 1024,
        downloadMaxRows: ending === "row limit" ? 1 : 10,
        stallMs: ending === "stall" ? 1000 : 60_000,
        downloadTimeoutMs: 30_000,
      },
    });
    try {
      const admin = await server.setupAdmin();
      const neighbour = await server.addUser(admin, {
        name: "Neighbour",
        email: "neighbour@example.com",
      });
      const { services } = server;
      const { gate, stops } = services.pipeline;
      const person = (await admin.me()).user.id;
      const subject = await loadUserSubject(services.db, person, null);
      if (!subject) throw new Error("Missing person.");

      const { id, settingsVersion } = await admin.ok(datasourceRoutes.create, {
        body: { name: exit ? "Exit" : "Reply", engine: "duckdb", settings, access: "query" },
      });
      const params = { id };
      const { revision } = await admin.ok(permissionRoutes.data, { params });
      await admin.ok(permissionRoutes.replaceData, {
        params,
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
      const query = (text: string): Query => ({
        version: 1,
        type: "native",
        language: "sql",
        datasourceId: id,
        tags: [],
        text,
      });
      if (ending === "SQL review") await sharing(admin);
      const saved =
        ending === "report CSV" || ending === "report answer" || ending === "SQL review"
          ? await admin.ok(questionRoutes.create, {
              body: {
                collectionId: ROOT_COLLECTION_ID,
                name: "Report",
                query: query(
                  ending === "report CSV"
                    ? "SELECT repeat('x',32) AS n"
                    : "SELECT i FROM range(4) t(i)",
                ),
              },
            })
          : null;
      const again = () =>
        runResult(admin, runRoutes.adHoc, { body: { query: query("SELECT 2 AS n"), fresh: true } });
      const key = `source:${id}`;
      let pid: number | undefined;
      let sent = 0;
      const requests = channel("novi.engine.request");
      const watch = (event: unknown) => {
        const message = event as { method: string; pid: number; entry: string };
        if (!message.entry.endsWith("duckdb/engine.ts")) return;
        if (message.method === "run") sent++;
        if (message.method === "stop" && !pid) {
          // Suspend only this test's child, just before sending the stop.
          pid = message.pid;
          process.kill(pid, "SIGSTOP");
        }
      };
      const acquire = vi.spyOn(HostGroup.prototype, "acquire");
      const before = stops.sent;
      let closing: Promise<unknown> | undefined;
      let later: ReturnType<typeof again> | undefined;
      let file: Response | undefined;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const timers = vi.spyOn(globalThis, "setTimeout");
      requests.subscribe(watch);
      try {
        if (saved && ending === "SQL review") {
          closing = admin.ok(publicLinkRoutes.preview, {
            body: { kind: "question", id: saved.id },
          });
        } else if (saved) {
          const reader = reportSubject(
            subject,
            newId(),
            { kind: "question", id: saved.id },
            [[saved.id, saved.revision]],
            { csv: ending === "report CSV", parameters: {} },
          );
          const env = {
            services,
            subject: reader,
            scope: scopeFor(services, accessFor(services, reader)),
            now: server.clock.now().getTime(),
            signal: new AbortController().signal,
          };
          closing =
            ending === "report CSV"
              ? expect(subscriptionCsv(env, saved.id, {}, new Map())).rejects.toMatchObject({
                  code: "query-too-large",
                })
              : expect(
                  runQuery(env, {
                    kind: "subscription",
                    origin: "saved",
                    source: { type: "question", questionId: saved.id },
                    values: {},
                  }),
                ).resolves.toMatchObject({ truncated: true, rowCount: 1 });
        } else if (
          ending === "reader return" ||
          ending === "person stops" ||
          ending === "server stops"
        ) {
          const open = await openDownload(
            {
              services,
              subject,
              signal: new AbortController().signal,
              scope: scopeFor(services, accessFor(services, subject)),
              now: server.clock.now().getTime(),
            },
            {
              kind: "download",
              origin: "composed",
              source: { type: "query", query: query("SELECT 1 AS n") },
            },
          );
          if (ending === "server stops") services.pipeline.cancel();
          if (ending === "person stops") open.stop();
          closing = open.batches.return?.();
          await open.finish(0);
        } else {
          const text =
            ending === "oversize value"
              ? "SELECT repeat('x',32) AS n"
              : ending === "row limit" || ending === "byte limit"
                ? "SELECT i FROM range(4) t(i)"
                : "SELECT repeat('x',300000) AS n";
          file = await rawRequest(server, admin, runRoutes.downloadAdHoc, {
            body: { query: query(text), format: "csv" },
          });
          expect(file.status).toBe(200);
          if (ending === "client leaves") await file.body?.cancel();
          else if (ending === "stall" || ending === "time limit") {
            await until(() =>
              timers.mock.calls.some(([, ms]) => ms === services.pipeline.limits.stallMs),
            );
            vi.advanceTimersByTime(ending === "stall" ? 1000 : 30_000);
            await expect(file.text()).rejects.toMatchObject({
              code: ending === "stall" ? "query-cancelled" : "query-timeout",
            });
          } else {
            const rows = (await file.text()).trim().split("\n");
            expect(rows).toHaveLength(
              ending === "oversize value" ? 1 : ending === "row limit" ? 2 : 3,
            );
          }
        }
        await until(() => pid !== undefined);
        const call = acquire.mock.calls.find(([, , run]) => run);
        if (!call || !pid) throw new Error("Missing stop.");
        const [pool, , run, , owner] = call;
        if (!run || !owner) throw new Error("Missing starter.");
        const slot = pool.ordinary;
        expect
          .soft([
            stops.sent - before,
            stops.open,
            gate.running(key),
            gate.running(`user:${person}`),
            slot.stops,
          ])
          .toEqual([1, 1, 1, 1, 1]);
        expect.soft(pool.context.engineOwner?.(run)).toBe(owner);
        expect([...slot.runs.values()]).toContain(run);
        if (ending !== "server stops") {
          await admin.ok(datasourceRoutes.update, {
            params,
            body: { settings: { ...settings, maxConnections: 3 }, settingsVersion },
          });
          later = again();
          await until(() => acquire.mock.calls.length >= 2);
          expect.soft(acquire.mock.calls[1]?.[4]).toBe(owner);
          const other = await runResult(neighbour, runRoutes.adHoc, {
            body: { query: query("SELECT 3 AS n"), fresh: true },
          });
          expect(other.rowCount).toBe(1);
          expect.soft(sent).toBe(2);
          expect.soft(gate.running(key)).toBe(1);
          expect.soft(slot.busy).toBe(true);
          expect.soft(pool.context.engineOwner?.(run)).toBe(owner);
        }
        process.kill(pid, exit ? "SIGKILL" : "SIGCONT");
        pid = undefined;
        requests.unsubscribe(watch);
        await closing;
        if (later) {
          expect((await later).rowCount).toBe(1);
          const next = await acquire.mock.results[1]?.value;
          expect(next).toBeDefined();
          expect(next?.key !== undefined).toBe(exit);
        }
        await until(() => slot.stops === 0 && stops.open === 0 && gate.running(key) === 0);
        expect(pool.context.engineOwner?.(run)).toBeUndefined();
        expect([slot.stops, slot.runs.size, slot.busy, gate.running(`user:${person}`)]).toEqual([
          0,
          0,
          false,
          0,
        ]);
        const warnings = server.logs.lines.filter((line) => line.datasourceId === id && line.cause);
        if (exit) expect(warnings).toMatchObject([{ people: 1, apart: false, signal: "SIGKILL" }]);
        else expect(warnings).toHaveLength(0);
      } finally {
        requests.unsubscribe(watch);
        if (pid) process.kill(pid, "SIGCONT");
        timers.mockRestore();
        vi.useRealTimers();
        acquire.mockRestore();
        await Promise.allSettled([closing, later, file?.body?.cancel()]);
      }
    } finally {
      await server.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
