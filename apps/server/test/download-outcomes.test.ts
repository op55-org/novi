import type { DriverValue, RunEnd } from "@novi/connectors";
import {
  DOWNLOAD_ID_HEADER,
  type DownloadOutcome,
  newId,
  questionRoutes,
  runRoutes,
  visitorRoutes,
} from "@novi/core";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { downloadOutcome } from "../src/access/downloads.ts";
import { queryExecutions } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import type { RunLimits } from "../src/pipeline/limits.ts";
import { startCluster } from "./support/cluster.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, rawRequest, type SampleWorld } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * How a download ended, which its file cannot say: whether it is all of
 * the answer, how many rows it holds, and what cut it, asked for by the id
 * its response named, from its last byte on, by whoever downloaded it.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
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
function rowsOf(text: string, format: "csv" | "jsonl"): string[] {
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
async function downloaded(sql: string, format: "csv" | "jsonl" = "csv") {
  const client = world.clients.analyst;
  const response = await rawRequest(world.server, client, runRoutes.downloadAdHoc, {
    body: { query: world.native(sql), format },
  });
  const id = idOf(response);
  const rows = rowsOf(await response.text(), format);
  return { rows, outcome: await outcomeOf(client, id) };
}

const FORMATS = ["csv", "jsonl"] as const;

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

  it("of an answer without rows is whole", async () => {
    expect(await downloaded("SELECT id FROM orders WHERE id < 0")).toEqual({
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
    await vi.waitFor(
      async () =>
        expect(await outcomeOf(analyst, params.id)).toMatchObject({
          state: "failed",
          code: "query-cancelled",
        }),
      { timeout: 30_000, interval: 50 },
    );
  });
});

it("is recorded before the file ends, so whoever read its last byte can ask any server", {
  timeout: 60_000,
}, async () => {
  const on = await startCluster({ servers: 2, statementLimit: 4 });
  try {
    const [writer] = on.servers;
    if (!writer) throw new Error("Missing server");
    const recording = writer.stage.hold((text) =>
      text.startsWith('insert into "query_executions"'),
    );
    const response = await rawRequest(writer.novi, on.client(0, "admin"), runRoutes.downloadAdHoc, {
      body: { query: on.byRegion(), format: "csv" },
    });
    const params = { id: idOf(response) };
    const other = on.client(1, "admin");
    let ended = false;
    const read = response.text().finally(() => {
      ended = true;
    });
    try {
      await recording.reached;
      // Every row is written, and how it ended is not: its reader still waits for the end.
      await other.fails(runRoutes.downloadOutcome, { params }, "not-found");
      for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(ended).toBe(false);
    } finally {
      recording.release();
    }
    const rows = rowsOf(await read, "csv").length;
    expect(await outcomeOf(other, params.id)).toEqual({ state: "whole", rows });
  } finally {
    await on.stop();
  }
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
