import { request } from "node:http";
import { setTimeout as tick } from "node:timers/promises";
import type { DriverValue, RunEnd } from "@novi/connectors";
import {
  DOWNLOAD_ID_HEADER,
  type DownloadFormat,
  type DownloadOutcome,
  EXCEL_LIMITS,
  NoviError,
  newId,
  questionRoutes,
  routeUrl,
  runRoutes,
  visitorRoutes,
} from "@novi/core";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { downloadOutcome } from "../src/access/downloads.ts";
import { queryExecutions } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { RECORD_WAIT_MS } from "../src/pipeline/download.ts";
import type { RunLimits } from "../src/pipeline/limits.ts";
import { createHttpServer } from "../src/start.ts";
import { startCluster } from "./support/cluster.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, rawRequest, type SampleWorld } from "./support/sample-world.ts";
import { ORIGIN, type TestClient } from "./support/server.ts";
import { waitFor } from "./support/waiting.ts";
import { readWorkbook, unzip } from "./support/workbook.ts";

/**
 * How a download ended, which its file cannot say: whether it is all of
 * the answer, how many rows it holds, what cut it, and why it broke, asked
 * for by the id its response named, from where the file ends or breaks, by
 * whoever downloaded it.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
});
afterAll(() => world?.stop());

/** Runs `work` under other limits, and puts the world's back. */
async function under<T>(changed: Partial<RunLimits>, work: () => Promise<T>): Promise<T> {
  const limits = world.server.services.pipeline.limits;
  const before = { ...limits };
  Object.assign(limits, changed);
  try {
    return await work();
  } finally {
    Object.assign(limits, before);
  }
}

/** The id a file's response names. */
function idOf(response: Response): string {
  expect(response.status).toBe(200);
  const id = response.headers.get(DOWNLOAD_ID_HEADER);
  if (id === null) throw new Error("The file names no download.");
  return id;
}

/** The rows of a file, each parsed: whatever a limit did, the file holds rows and nothing else. */
function rowsOf(file: string | Buffer, format: DownloadFormat): string[] {
  if (format === "xlsx") {
    return readWorkbook(file as Buffer).rows.map((row) => String(row[0]?.value));
  }
  const text = String(file);
  if (format === "jsonl") {
    return text
      .split("\n")
      .slice(0, -1)
      .map((line) => String(Object.values(JSON.parse(line) as object)[0]));
  }
  expect(text.endsWith("\r\n")).toBe(true);
  return text.split("\r\n").slice(1, -1);
}

const outcomeOf = (client: TestClient, id: string): Promise<DownloadOutcome> =>
  client.ok(runRoutes.downloadOutcome, { params: { id } });

/** Downloads SQL as the analyst, reads the file whole, and asks at once how it ended. */
async function downloaded(sql: string, format: DownloadFormat = "csv") {
  const client = world.clients.analyst;
  const response = await rawRequest(world.server, client, runRoutes.downloadAdHoc, {
    body: { query: world.native(sql), format },
  });
  const id = idOf(response);
  const rows = rowsOf(Buffer.from(await response.arrayBuffer()), format);
  return { rows, outcome: await outcomeOf(client, id) };
}

const FORMATS = ["xlsx", "csv", "jsonl"] as const;

describe("a download's outcome", () => {
  for (const format of FORMATS) {
    it(`${format}: is whole one row under the limit and at it, and cut one row over`, async () => {
      await under({ downloadMaxRows: 3 }, async () => {
        const ids = (count: number) =>
          downloaded(`SELECT id FROM orders ORDER BY id LIMIT ${count}`, format);
        expect(await ids(2)).toEqual({ rows: ["1", "2"], outcome: { state: "whole", rows: 2 } });
        expect(await ids(3)).toEqual({
          rows: ["1", "2", "3"],
          outcome: { state: "whole", rows: 3 },
        });
        expect(await ids(4)).toEqual({
          rows: ["1", "2", "3"],
          outcome: { state: "cut", rows: 3, cut: "rows" },
        });
      });
    });

    it(`${format}: says the next row was too large to write`, async () => {
      await under({ downloadMaxRowBytes: 100 }, async () => {
        const { rows, outcome } = await downloaded(
          "SELECT printf('%070d', 1) AS a UNION ALL SELECT printf('%070d', 2) UNION ALL SELECT printf('%0100d', 3)",
          format,
        );
        expect(rows).toHaveLength(2);
        expect(outcome).toEqual({ state: "cut", rows: 2, cut: "value" });
      });
    });

    it(`${format}: says the bytes a download may read ran out`, async () => {
      await under({ downloadMaxBytes: 200 }, async () => {
        const { rows, outcome } = await downloaded("SELECT id FROM orders ORDER BY id", format);
        expect(rows.length).toBeGreaterThan(0);
        expect(outcome).toEqual({ state: "cut", rows: rows.length, cut: "bytes" });
      });
    });
  }

  it("xlsx: says the next row holds more than a cell of Excel's", async () => {
    const most = EXCEL_LIMITS.characters;
    const sql = `SELECT printf('%0${most}d', 1) AS a UNION ALL SELECT printf('%0${most + 1}d', 2)`;
    const { rows, outcome } = await downloaded(sql, "xlsx");
    expect(rows.map((row) => row.length)).toEqual([most]);
    expect(outcome).toEqual({ state: "cut", rows: 1, cut: "format" });
  });

  it.each<[number, DriverValue, string]>([
    [2_000_000, 1, "format"],
    [EXCEL_LIMITS.rows, 1, "rows"],
    [2_000_000, { oversize: 1e9 }, "value"],
  ])(
    "xlsx: under a limit of %i rows, with %j after Excel's last, ends there, cut by %s",
    async (downloadMaxRows, after, cut) => {
      const lease = await world.server.services.connections.lease(world.ids.source);
      const real = lease.connection.run.bind(lease.connection);
      const batch: DriverValue[][] = Array.from({ length: 1024 }, () => [1]);
      // The database's part is played, for the rows are many and all alike.
      const spy = vi.spyOn(lease.connection, "run").mockImplementationOnce(async (...args) => {
        const handle = await real(...args);
        async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
          for (let given = 0; given < 1023; given++) yield batch;
          yield [...batch.slice(1), [after]];
          yield batch;
          return { complete: true };
        }
        return { ...handle, batches: batches() };
      });
      try {
        // Where a limit of the server's is met at the same row, a CSV would end there too.
        await under({ downloadMaxRows }, async () => {
          const response = await rawRequest(
            world.server,
            world.clients.analyst,
            runRoutes.downloadAdHoc,
            { body: { query: world.native("SELECT 1 AS n"), format: "xlsx" } },
          );
          const sheet = unzip(Buffer.from(await response.arrayBuffer())).get(
            "xl/worksheets/sheet1.xml",
          );
          expect(sheet?.subarray(-400).toString()).toContain('<row r="1048576"><c r="A1048576">');
          expect(sheet?.includes("1048577")).toBe(false);
          expect(await outcomeOf(world.clients.analyst, idOf(response))).toEqual({
            state: "cut",
            rows: EXCEL_LIMITS.rows,
            cut,
          });
        });
      } finally {
        spy.mockRestore();
        lease.release();
      }
    },
  );

  it("xlsx: is refused before it begins for a heading no cell holds, and gives its place back", async () => {
    const { analyst } = world.clients;
    const query = world.native(`SELECT 1 AS "${"n".repeat(EXCEL_LIMITS.characters + 1)}"`);
    const response = await rawRequest(world.server, analyst, runRoutes.downloadAdHoc, {
      body: { query, format: "xlsx" },
    });
    expect(response.ok).toBe(false);
    expect(await response.json()).toMatchObject({
      error: {
        code: "query-too-large",
        message: "A column's name does not fit in a cell of Excel. Download the answer as CSV.",
      },
    });
    const person = (await analyst.me()).user.id;
    await waitFor(
      () => world.server.services.pipeline.gate.running(`user:${person}`) === 0,
      "its place given back",
    );
  });

  it.each(FORMATS)("%s: of an answer without rows is whole", async (format) => {
    expect(await downloaded("SELECT id FROM orders WHERE id < 0", format)).toEqual({
      rows: [],
      outcome: { state: "whole", rows: 0 },
    });
  });

  it("is cut where the driver says the engine cut its rows, by what it says", async () => {
    const lease = await world.server.services.connections.lease(world.ids.source);
    const real = lease.connection.run.bind(lease.connection);
    try {
      for (const cut of ["rows", "bytes"] as const) {
        const spy = vi
          .spyOn(lease.connection, "run")
          .mockImplementation(async (request, options) => {
            const handle = await real(request, options);
            async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
              const rows = handle.batches[Symbol.asyncIterator]();
              for (;;) {
                const next = await rows.next();
                if (next.done) return { complete: false, cut };
                yield next.value;
              }
            }
            return { ...handle, batches: batches() };
          });
        try {
          expect(await downloaded("SELECT id FROM orders ORDER BY id LIMIT 2")).toEqual({
            rows: ["1", "2"],
            outcome: { state: "cut", rows: 2, cut },
          });
        } finally {
          spy.mockRestore();
        }
      }
    } finally {
      lease.release();
    }
  });

  it("is no failure where a limit cut it: neither its record nor what extensions see says one", async () => {
    const seen = new Map<string, string | null>();
    let watching = true;
    world.server.services.pipeline.hooks.add("afterRecord", (view) => {
      if (watching) seen.set(view.runId, view.errorCode);
      return undefined;
    });
    const sql = "SELECT id FROM orders ORDER BY id";
    try {
      await under({ downloadMaxRows: 1 }, () => downloaded(sql));
      await under({ downloadMaxBytes: 200 }, () => downloaded(sql));
      await under({ downloadMaxRowBytes: 100 }, () =>
        downloaded("SELECT printf('%0101d', 1) AS a"),
      );
      await downloaded("SELECT 1 AS a");
      // Extensions hear of a run after its file has ended.
      await waitFor(() => seen.size === 4, "the runs' records");
    } finally {
      watching = false;
    }
    const recorded = await world.server.services.db
      .select({
        id: queryExecutions.id,
        error: queryExecutions.errorCode,
        cut: queryExecutions.cut,
      })
      .from(queryExecutions)
      .where(inArray(queryExecutions.id, [...seen.keys()]));
    const inOrder = [...seen.keys()].map((id) => recorded.find((run) => run.id === id));
    expect(inOrder).toMatchObject([
      { error: null, cut: "rows" },
      { error: null, cut: "bytes" },
      { error: null, cut: "value" },
      { error: null, cut: null },
    ]);
    expect([...seen.values()]).toEqual([null, null, null, null]);
  });

  it("of a question built on SQL, whose rows wait for its columns to be checked, is told too", async () => {
    const { viewer } = world.clients;
    const id = world.ids.questions.onNative;
    const { revision } = await world.clients.admin.ok(questionRoutes.get, { params: { id } });
    const ended = async () => {
      const response = await rawRequest(world.server, viewer, runRoutes.downloadQuestion, {
        params: { id },
        body: { format: "csv", revision },
      });
      const rows = rowsOf(await response.text(), "csv").length;
      return { rows, outcome: await outcomeOf(viewer, idOf(response)) };
    };
    const { rows: all, outcome } = await ended();
    expect(all).toBeGreaterThan(1);
    expect(outcome).toEqual({ state: "whole", rows: all });
    await under({ downloadMaxRows: all - 1 }, async () => {
      expect(await ended()).toEqual({
        rows: all - 1,
        outcome: { state: "cut", rows: all - 1, cut: "rows" },
      });
    });
  });

  it("is not there while the file is written, and says a file that broke failed", async () => {
    const { analyst } = world.clients;
    const response = await rawRequest(world.server, analyst, runRoutes.downloadAdHoc, {
      body: {
        query: world.native(
          "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c",
        ),
        format: "csv",
      },
    });
    const params = { id: idOf(response) };
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await analyst.fails(runRoutes.downloadOutcome, { params }, "not-found");
    await reader.cancel();
    await waitFor(
      async () => (await analyst.call(runRoutes.downloadOutcome, { params })).status === 200,
      "the broken file's record",
    );
    expect(await outcomeOf(analyst, params.id)).toMatchObject({
      state: "failed",
      code: "query-cancelled",
    });
  });
});

describe("a file that breaks", () => {
  /** What `response`'s file breaks with, read on to there. */
  const broken = (response: Response): Promise<unknown> =>
    response.text().then(
      () => "read whole",
      (error: unknown) => error,
    );
  /** Starts the analyst's download of `sql`; its rows wait to be read. */
  const started = (sql: string, format: DownloadFormat = "csv") =>
    rawRequest(world.server, world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query: world.native(sql), format },
    });
  /** Has the data source fail with `error` once it has given `batches` of the next statement's rows. */
  async function failingAfter<T>(batches: number, error: Error, work: () => Promise<T>) {
    const lease = await world.server.services.connections.lease(world.ids.source);
    const real = lease.connection.run.bind(lease.connection);
    const spy = vi.spyOn(lease.connection, "run").mockImplementationOnce(async (...args) => {
      const handle = await real(...args);
      async function* until(): AsyncGenerator<DriverValue[][], RunEnd> {
        const rows = handle.batches[Symbol.asyncIterator]();
        for (let given = 0; given < batches; given++) {
          const next = await rows.next();
          if (next.done) return next.value;
          yield next.value;
        }
        await rows.return?.();
        throw error;
      }
      return { ...handle, batches: until() };
    });
    try {
      return await work();
    } finally {
      spy.mockRestore();
      lease.release();
    }
  }
  const GONE = new NoviError("datasource-unavailable", "The database closed the connection.");

  it("says it met its time limit, 30 minutes by the clock, and not a moment before", async () => {
    const { analyst } = world.clients;
    const { gate, limits } = world.server.services.pipeline;
    const person = (await analyst.me()).user.id;
    // The clock stands still but where the test moves it: a slow machine takes no time from it.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const response = await started("SELECT id FROM orders ORDER BY id LIMIT 3");
      const params = { id: idOf(response) };
      // Its last row is read from the data source, and none of them by its client.
      for (let round = 0; gate.running(`user:${person}`) > 0; round++) {
        if (round === 3_000) throw new Error("The rows were never written.");
        await tick(5);
      }
      expect(limits.downloadTimeoutMs).toBe(30 * 60_000);
      vi.advanceTimersByTime(limits.downloadTimeoutMs - 1);
      await analyst.fails(runRoutes.downloadOutcome, { params }, "not-found");
      vi.advanceTimersByTime(1);
      expect(await broken(response)).toMatchObject({ code: "query-timeout" });
      expect(await outcomeOf(analyst, params.id)).toEqual({
        state: "failed",
        rows: 3,
        code: "query-timeout",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says its data source stopped, in the driver's code or none, or failed its statement", async () => {
    const { analyst } = world.clients;
    for (const [error, code] of [
      [GONE, "datasource-unavailable"],
      [new Error("read ECONNRESET"), "datasource-unavailable"],
      [new NoviError("query-failed", "The statement ran out of memory."), "query-failed"],
    ] as const) {
      await failingAfter(1, error, async () => {
        const response = await started("SELECT id FROM orders ORDER BY id LIMIT 3");
        expect(await broken(response)).not.toBe("read whole");
        const outcome = await outcomeOf(analyst, idOf(response));
        expect(outcome).toEqual({ state: "failed", rows: 3, code });
      });
    }
  });

  it("is broken as an Excel file too, after its first rows and where its reader leaves", async () => {
    const { analyst } = world.clients;
    const { gate } = world.server.services.pipeline;
    const person = (await analyst.me()).user.id;
    await failingAfter(1, GONE, async () => {
      const response = await started("SELECT id FROM orders ORDER BY id LIMIT 3", "xlsx");
      expect(await broken(response)).toMatchObject({ code: "datasource-unavailable" });
      expect(await outcomeOf(analyst, idOf(response))).toEqual({
        state: "failed",
        rows: 3,
        code: "datasource-unavailable",
      });
    });
    const response = await started(
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c",
      "xlsx",
    );
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    // Past what it begins with: rows are being compressed.
    for (let read = 0; read < 100_000; ) read += (await reader.read()).value?.length ?? 0;
    await reader.cancel();
    await waitFor(() => gate.running(`user:${person}`) === 0, "its place given back");
    const params = { id: idOf(response) };
    await waitFor(
      async () => (await analyst.call(runRoutes.downloadOutcome, { params })).status === 200,
      "the file's record",
    );
    expect(await outcomeOf(analyst, params.id)).toMatchObject({
      state: "failed",
      code: "query-cancelled",
    });
  });

  it("reaches a script over its connection without the answer's end", async () => {
    const { analyst } = world.clients;
    const http = createHttpServer(world.server.app.fetch);
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    /** Downloads as a script does: what came, and whether the answer's end did. */
    const scripted = () =>
      new Promise<{ id: string; text: string; complete: boolean }>((resolve, reject) => {
        const sent = request(
          {
            host: "127.0.0.1",
            port: address.port,
            path: routeUrl(runRoutes.downloadAdHoc.path),
            method: "POST",
            headers: {
              origin: ORIGIN,
              "x-novi-request": "1",
              "content-type": "application/json",
              cookie: analyst.cookie ?? "",
            },
          },
          (answer) => {
            let text = "";
            answer.setEncoding("utf8");
            answer.on("data", (chunk: string) => {
              text += chunk;
            });
            answer.on("error", () => undefined);
            answer.on("close", () =>
              resolve({
                id: String(answer.headers[DOWNLOAD_ID_HEADER.toLowerCase()]),
                text,
                complete: answer.complete,
              }),
            );
          },
        );
        sent.on("error", reject);
        const query = world.native("SELECT id FROM orders ORDER BY id LIMIT 3");
        sent.end(JSON.stringify({ query, format: "csv" }));
      });
    try {
      const whole = await scripted();
      expect(whole.complete).toBe(true);
      expect(rowsOf(whole.text, "csv")).toHaveLength(3);
      expect(await outcomeOf(analyst, whole.id)).toEqual({ state: "whole", rows: 3 });

      const partial = await failingAfter(1, GONE, scripted);
      expect(partial.complete).toBe(false);
      expect(await outcomeOf(analyst, partial.id)).toEqual({
        state: "failed",
        rows: 3,
        code: "datasource-unavailable",
      });
    } finally {
      await new Promise((resolve) => http.close(resolve));
    }
  });
});

it.each(["ends", "breaks"] as const)(
  "is recorded before its file %s, so whoever read to there can ask any server",
  async (way) => {
    const on = await startCluster({ servers: 2, statementLimit: 4 });
    try {
      const [writer] = on.servers;
      if (!writer) throw new Error("Missing server");
      const recording = writer.stage.hold((text) =>
        text.startsWith('insert into "query_executions"'),
      );
      const response = await rawRequest(
        writer.novi,
        on.client(0, "admin"),
        runRoutes.downloadAdHoc,
        {
          body: { query: on.byRegion(), format: "csv" },
        },
      );
      const params = { id: idOf(response) };
      const other = on.client(1, "admin");
      // Its rows are still to be read, so the server that writes it breaks it by stopping.
      if (way === "breaks") writer.novi.cancel();
      let settled = false;
      const read = response.text().then(
        (text) => {
          settled = true;
          return { text, error: null };
        },
        (error: unknown) => {
          settled = true;
          return { text: null, error };
        },
      );
      try {
        await recording.reached;
        // How it ended is not recorded yet: its reader still waits.
        await other.fails(runRoutes.downloadOutcome, { params }, "not-found");
        for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
      } finally {
        recording.release();
      }
      const { text, error } = await read;
      const outcome = await outcomeOf(other, params.id);
      if (way === "ends") {
        expect(outcome).toEqual({ state: "whole", rows: rowsOf(text ?? "", "csv").length });
      } else {
        expect(error).toMatchObject({ code: "query-cancelled" });
        expect(outcome).toMatchObject({ state: "failed", code: "query-cancelled" });
      }
    } finally {
      await on.stop();
    }
  },
);

describe("a file's end", () => {
  const sql = "SELECT id FROM orders ORDER BY id LIMIT 3";
  const breaking = new NoviError("datasource-unavailable", "The database closed the connection.");
  const started = () =>
    rawRequest(world.server, world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query: world.native(sql), format: "csv" },
    });

  it("waits for no extension, whole or broken: a hook held open holds no file", async () => {
    let release = () => {};
    let entered = 0;
    let holding = true;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.server.services.pipeline.hooks.add("afterRecord", async () => {
      if (!holding) return undefined;
      entered++;
      await held;
      return undefined;
    });
    const { analyst } = world.clients;
    const lease = await world.server.services.connections.lease(world.ids.source);
    const real = lease.connection.run.bind(lease.connection);
    try {
      const whole = await started();
      expect(rowsOf(await whole.text(), "csv")).toHaveLength(3);
      expect(await outcomeOf(analyst, idOf(whole))).toEqual({ state: "whole", rows: 3 });

      const spy = vi.spyOn(lease.connection, "run").mockImplementationOnce(async (...args) => {
        const handle = await real(...args);
        async function* failing(): AsyncGenerator<DriverValue[][], RunEnd> {
          const next = await handle.batches[Symbol.asyncIterator]().next();
          if (!next.done) yield next.value;
          throw breaking;
        }
        return { ...handle, batches: failing() };
      });
      const broken = await started();
      await expect(broken.text()).rejects.toMatchObject({ code: "datasource-unavailable" });
      spy.mockRestore();
      expect(await outcomeOf(analyst, idOf(broken))).toMatchObject({ state: "failed" });
      await waitFor(() => entered === 2, "the hook to be entered twice");
    } finally {
      holding = false;
      release();
      lease.release();
    }
  });

  it("waits for its record no longer than its time, and is then taken for nothing it is not", async () => {
    const on = await startCluster({ servers: 1, statementLimit: 4 });
    try {
      const [writer] = on.servers;
      if (!writer) throw new Error("Missing server");
      const recording = writer.stage.hold((text) =>
        text.startsWith('insert into "query_executions"'),
      );
      const client = on.client(0, "admin");
      const response = await rawRequest(writer.novi, client, runRoutes.downloadAdHoc, {
        body: { query: on.byRegion(), format: "csv" },
      });
      const params = { id: idOf(response) };
      // It ends only as it is read, from here on: the test moves the clock of its wait.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const read = response.text();
      try {
        await recording.reached;
        vi.advanceTimersByTime(RECORD_WAIT_MS);
        expect(rowsOf(await read, "csv").length).toBeGreaterThan(0);
        await client.fails(runRoutes.downloadOutcome, { params }, "not-found");
      } finally {
        recording.release();
      }
    } finally {
      vi.useRealTimers();
      await on.stop();
    }
  });
});

describe("who is told how a download ended", () => {
  it("whoever downloaded it, of two at once, and nobody else", async () => {
    const { admin, analyst, regional } = world.clients;
    await under({ downloadMaxRows: 3 }, async () => {
      const id = world.ids.questions.byCountryVia;
      const { revision } = await admin.ok(questionRoutes.get, { params: { id } });
      const [cut, whole] = await Promise.all([
        rawRequest(world.server, analyst, runRoutes.downloadAdHoc, {
          body: { query: world.native("SELECT id FROM orders ORDER BY id"), format: "csv" },
        }),
        rawRequest(world.server, regional, runRoutes.downloadQuestion, {
          params: { id },
          body: { format: "jsonl", revision },
        }),
      ]);
      await Promise.all([cut.text(), whole.text()]);
      const [ofCut, ofWhole] = [idOf(cut), idOf(whole)];
      expect(await outcomeOf(analyst, ofCut)).toEqual({ state: "cut", rows: 3, cut: "rows" });
      expect(await outcomeOf(regional, ofWhole)).toEqual({ state: "whole", rows: 1 });

      // Another's, and an administrator asking, are answered as one that was never made.
      const refused = async (client: TestClient, of: string) =>
        client.fails(runRoutes.downloadOutcome, { params: { id: of } }, "not-found");
      const never = await refused(analyst, newId());
      expect(await refused(analyst, ofWhole)).toEqual(never);
      expect(await refused(regional, ofCut)).toEqual(never);
      expect(await refused(admin, ofCut)).toEqual(never);
      await world.server
        .client()
        .fails(runRoutes.downloadOutcome, { params: { id: ofCut } }, "unauthenticated");
    });
  });

  it("not of a run that is no download, even to whoever ran it", async () => {
    const { analyst } = world.clients;
    const ran = await analyst.call(runRoutes.adHoc, { body: { query: world.table("products") } });
    const [started] = String(ran.body).split("\n");
    const { runId } = JSON.parse(started ?? "") as { runId: string };
    await analyst.fails(runRoutes.downloadOutcome, { params: { id: runId } }, "not-found");
  });

  it("no agent acting for the person, and nobody through a public link", async () => {
    const { analyst } = world.clients;
    const response = await rawRequest(world.server, analyst, runRoutes.downloadAdHoc, {
      body: { query: world.native("SELECT 1 AS n"), format: "csv" },
    });
    await response.text();
    const id = idOf(response);
    const { db } = world.server.services;
    const subject = await loadUserSubject(db, (await analyst.me()).user.id, null);
    if (!subject) throw new Error("No subject.");
    expect(await downloadOutcome(db, subject, id)).toEqual({ state: "whole", rows: 1 });
    const none = new Set<string>();
    const agent = {
      tokenId: newId(),
      client: { id: newId(), kind: "personal" as const, name: null },
      scopes: new Set(["content:read", "data:read"] as const),
      dataSourceIds: null,
      collectionIds: null,
      tool: null,
    };
    const link = {
      id: newId(),
      publicationId: newId(),
      lifetime: 60,
      sources: none,
      tables: none,
      nativeSources: none,
    };
    for (const narrowed of [
      { ...subject, invocation: agent },
      { ...subject, link },
    ]) {
      await expect(downloadOutcome(db, narrowed, id)).rejects.toMatchObject({ code: "not-found" });
    }
  });

  it("a visitor of a public link downloads nothing, and learns nothing of anyone's download", async () => {
    const { admin } = world.clients;
    await sharing(admin);
    const id = world.ids.questions.byCountryVia;
    const link = await makeLink(admin, { kind: "question", id });
    const { revision } = await admin.ok(questionRoutes.get, { params: { id } });
    const body = { format: "csv" as const, revision };
    const guest = world.server.client();
    // No route of a visitor's answers with a file, and the link opens none that does.
    expect(Object.values(visitorRoutes).filter((route) => route.stream === "file")).toEqual([]);
    await guest.fails(
      runRoutes.downloadQuestion,
      { params: { id }, body },
      "unauthenticated",
      link.options,
    );
    // The publisher's own download is not the visitor's, though a visitor runs as the publisher.
    const response = await rawRequest(world.server, admin, runRoutes.downloadQuestion, {
      params: { id },
      body,
    });
    await response.text();
    await guest.fails(
      runRoutes.downloadOutcome,
      { params: { id: idOf(response) } },
      "unauthenticated",
      link.options,
    );
    // Nor is what a visitor ran a download of the publisher's.
    const page = await guest.ok(visitorRoutes.page, {}, link.options);
    const ran = await answer(guest, link, page.publicationId, page.cards[0]?.id ?? "");
    if (typeof ran === "string") throw new Error(ran);
    await admin.fails(runRoutes.downloadOutcome, { params: { id: ran.runId } }, "not-found");
  });
});
