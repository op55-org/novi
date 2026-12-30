import { col, dashboardRoutes, newId, questionRoutes, runRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutions } from "../src/db/schema.ts";
import { attachment } from "../src/pipeline/download.ts";
import {
  buildSampleWorld,
  type Person,
  rawRequest,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";
import { waitFor } from "./support/waiting.ts";
import { dayOf, readWorkbook } from "./support/workbook.ts";

/**
 * Downloads: every row of a question, a card, or a query, written from the
 * driver as it is read, with the same access as running it.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
});
afterAll(() => world?.stop());

type Row = Record<string, string | number | null>;
const sql = (text: string, ...params: (string | number)[]) =>
  world.sample.prepare(text).all(...params) as Row[];

/** The CSV's lines without the byte order mark, the last empty one dropped. */
const csvLines = (text: string) => text.replace(/^﻿/, "").split("\r\n").slice(0, -1);

/** A download as the browser gets it: status, headers, and the file's exact bytes as text. */
async function download(
  client: TestClient,
  route: Parameters<typeof rawRequest>[2],
  input: object,
): Promise<{ status: number; headers: Headers; body: string; json: unknown }> {
  const response = await rawRequest(world.server, client, route, input as never);
  // Decoded without dropping a byte order mark, as a file saved from it keeps it.
  const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    // A file, not an error.
  }
  return { status: response.status, headers: response.headers, body, json };
}

/** A question's revision now. */
const questionAt = async (id: string) =>
  (await world.clients.admin.ok(questionRoutes.get, { params: { id } })).revision;

/** A dashboard's revision now, and its card's question's. */
async function cardAt(dashboardId: string, cardId: string) {
  const read = await world.clients.admin.ok(dashboardRoutes.get, { params: { id: dashboardId } });
  const card = read.cards.find((each) => each.id === cardId);
  const question = card?.kind === "question" && card.question.available ? card.question : null;
  return { revision: read.revision, questionRevision: question?.revision ?? 1 };
}

/** The runs recorded as downloads. */
const downloads = () =>
  world.server.services.db
    .select()
    .from(queryExecutions)
    .where(eq(queryExecutions.context, "download"));

describe("a download", () => {
  it("writes every row of a saved question, past the rows a run shows, named after it", async () => {
    const result = await download(world.clients.viewer, runRoutes.downloadQuestion, {
      params: { id: world.ids.questions.plainOrders },
      body: { format: "csv", revision: await questionAt(world.ids.questions.plainOrders) },
    });
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(result.headers.get("content-disposition")).toBe(
      `attachment; filename="Orders.csv"; filename*=UTF-8''Orders.csv`,
    );
    const text = result.body;
    expect(text.startsWith("﻿")).toBe(true);
    const lines = csvLines(text);
    const orders = Number(sql("SELECT count(*) AS n FROM orders")[0]?.n);
    expect(orders).toBeGreaterThan(10_000);
    expect(lines).toHaveLength(orders + 1);
    expect(lines[0]).toBe("ID,Customer ID,Status,Total");
    const [first] = sql("SELECT id, customer_id, status, total FROM orders ORDER BY id LIMIT 1");
    expect(lines).toContain([first?.id, first?.customer_id, first?.status, first?.total].join(","));
    // Recorded as a run, with the rows it wrote.
    expect(await downloads()).toEqual([
      expect.objectContaining({
        questionId: world.ids.questions.plainOrders,
        rowCount: orders,
        errorCode: null,
      }),
    ]);
  });

  it("applies the person's row policies", async () => {
    const result = await download(world.clients.regional, runRoutes.downloadQuestion, {
      params: { id: world.ids.questions.byCountryVia },
      body: { format: "jsonl", revision: await questionAt(world.ids.questions.byCountryVia) },
    });
    expect(result.status).toBe(200);
    const rows = result.body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Row);
    expect(rows.map((row) => row["Customer → Country"])).toEqual([world.country]);
  });

  it("is refused before the file starts, as running it would be", async () => {
    const viewer = await download(world.clients.viewer, runRoutes.downloadAdHoc, {
      body: { query: world.table("orders"), format: "csv" },
    });
    expect(viewer.status).toBe(403);
    expect(viewer.json).toMatchObject({ error: { code: "forbidden" } });
    const nobody = await download(world.clients.nobody, runRoutes.downloadQuestion, {
      params: { id: world.ids.questions.plainOrders },
      body: { format: "csv", revision: 99 },
    });
    // A question they may not see answers as one that does not exist.
    expect(nobody.status).toBe(404);
  });

  it("writes values exactly as the data source gave them", async () => {
    const query = world.native(
      "SELECT 9007199254740993 AS big, 0.1 + 0.2 AS sum, 'x' AS t, NULL AS missing, 1 = 1 AS yes",
    );
    const csv = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query, format: "csv" },
    });
    expect(csvLines(csv.body)).toEqual([
      "big,sum,t,missing,yes",
      "9007199254740993,0.30000000000000004,x,,1",
    ]);
    const jsonl = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query, format: "jsonl" },
    });
    expect(jsonl.headers.get("content-type")).toBe("application/jsonl; charset=utf-8");
    expect(jsonl.body).toBe(
      '{"big":9007199254740993,"sum":0.30000000000000004,"t":"x","missing":null,"yes":1}\n',
    );
  });

  it("escapes CSV cells a spreadsheet would read as a formula, but not numbers", async () => {
    const query = world.native(
      "SELECT '=1+2' AS a, '-5' AS b, '@SUM(A1)' AS c, '+x' AS d, 'a,\"b\"' AS e, -3 AS f",
    );
    const csv = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query, format: "csv" },
    });
    expect(csvLines(csv.body)[1]).toBe(`'=1+2,-5,'@SUM(A1),'+x,"a,""b""",-3`);
  });

  it("as an Excel file holds each value as what it is, its times on the screen's clock", async () => {
    const orders = world.table("orders");
    const response = await rawRequest(
      world.server,
      world.clients.analyst,
      runRoutes.downloadAdHoc,
      {
        body: {
          query: {
            ...orders,
            stages: [
              {
                fields: [col("id"), col("status"), col("created_at"), col("total")],
                orderBy: [{ by: col("id"), direction: "asc" }],
                limit: 2,
              },
            ],
          },
          format: "xlsx",
        },
      },
    );
    expect(response.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(response.headers.get("content-disposition")).toContain('filename="Query.xlsx"');
    const read = readWorkbook(Buffer.from(await response.arrayBuffer()));
    expect(read).toMatchObject({
      sheet: "Query",
      header: ["ID", "Status", "Created at", "Total"],
      frozen: 1,
    });
    const listed = sql("SELECT id, status, created_at, total FROM orders ORDER BY id LIMIT 2");
    expect(read.rows.map((row) => row.map((cell) => cell?.type))).toEqual(
      listed.map(() => ["number", "text", "number", "number"]),
    );
    expect(
      read.rows.map(([id, status, at, total]) => [
        id?.value,
        status?.value,
        dayOf(at?.value).replace("T", " ").slice(0, 19),
        total?.value,
      ]),
    ).toEqual(
      listed.map((row) => [row.id, row.status, String(row.created_at).slice(0, 19), row.total]),
    );
  });

  it("of a dashboard card applies the dashboard's filters, and is named after the card", async () => {
    const result = await download(world.clients.viewer, runRoutes.downloadCard, {
      params: { id: world.ids.dashboard, cardId: world.ids.cards.byStatus },
      body: {
        format: "csv",
        ...(await cardAt(world.ids.dashboard, world.ids.cards.byStatus)),
        parameters: { status: "Shipped" },
      },
    });
    expect(result.status).toBe(200);
    expect(csvLines(result.body)).toEqual([
      "Status,Count",
      `Shipped,${sql("SELECT count(*) AS n FROM orders WHERE status = 'Shipped'")[0]?.n}`,
    ]);
    expect(result.headers.get("content-disposition")).toContain("Orders by status.csv");
  });

  it("names every draft and card column once by its displayed label", async () => {
    const { admin } = world.clients;
    const query = world.native('SELECT 20 AS x, 10 AS x, 150 AS x_2, 12 AS ""');
    const collectionId = world.ids.shared;
    const question = await admin.ok(questionRoutes.create, {
      body: { name: "Amounts", collectionId, query },
    });
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Amounts", collectionId },
    });
    const cardId = newId();
    await admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        revision: board.revision,
        name: "Amounts",
        description: null,
        parameters: [],
        tabs: [],
        cards: [
          {
            id: cardId,
            tabId: null,
            kind: "question",
            questionId: question.id,
            x: 0,
            y: 0,
            w: 4,
            h: 4,
          },
        ],
      },
    });
    for (const format of ["csv", "jsonl"]) {
      const draft = await download(admin, runRoutes.downloadAdHoc, { body: { query, format } });
      const card = await download(admin, runRoutes.downloadCard, {
        params: { id: board.id, cardId },
        body: { format, ...(await cardAt(board.id, cardId)) },
      });
      for (const file of [draft, card]) {
        expect(file.status).toBe(200);
        expect
          .soft(file.body.trim())
          .toBe(
            format === "csv"
              ? "x,x_3,x_2,column_4\r\n20,10,150,12"
              : '{"x":20,"x_3":10,"x_2":150,"column_4":12}',
          );
      }
    }
  });

  it("keeps CSV headers distinct even after protecting a spreadsheet from formulas", async () => {
    const query = world.native(`SELECT 1 AS "=x",2 AS "'=x",3 AS "'=x_2"`);
    const csv = await download(world.clients.admin, runRoutes.downloadAdHoc, {
      body: { query, format: "csv" },
    });
    expect(csvLines(csv.body)).toEqual(["'=x,'=x_3,'=x_2", "1,2,3"]);
  });

  it("stops at its own row limit", async () => {
    const limits = world.server.services.pipeline.limits;
    const before = limits.downloadMaxRows;
    limits.downloadMaxRows = 3;
    try {
      const result = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
        body: { query: world.native("SELECT id FROM orders ORDER BY id"), format: "csv" },
      });
      expect(csvLines(result.body)).toEqual(["id", "1", "2", "3"]);
    } finally {
      limits.downloadMaxRows = before;
    }
  });

  it("cancels its statement and gives back its place when the client goes", async () => {
    const pipeline = world.server.services.pipeline;
    // An earlier download may still be giving back its place.
    await waitFor(() => pipeline.gate.running(`source:${world.ids.source}`) === 0);
    const query = world.native(
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c",
    );
    const response = await rawRequest(
      world.server,
      world.clients.analyst,
      runRoutes.downloadAdHoc,
      {
        body: { query, format: "csv" },
      },
    );
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    expect(pipeline.gate.running(`source:${world.ids.source}`)).toBe(1);
    await reader.cancel();
    await waitFor(() => pipeline.gate.running(`source:${world.ids.source}`) === 0);
    await waitFor(async () =>
      (await downloads()).some((run) => run.errorCode === "query-cancelled"),
    );
  });
});

describe("a download in the order on screen", () => {
  /** A CSV's rows of `columns` as the sample database lists them. */
  const lines = (rows: Row[], columns: string[]) =>
    rows.map((row) => columns.map((column) => row[column]).join(","));

  it("lists every row in the sort a person gave the table, made total with its key as its windows are", async () => {
    const id = world.ids.questions.plainOrders;
    const result = await download(world.clients.viewer, runRoutes.downloadQuestion, {
      params: { id },
      body: {
        format: "csv",
        revision: await questionAt(id),
        sort: [{ column: "total", direction: "desc" }],
      },
    });
    expect(result.status).toBe(200);
    const [head, ...rows] = csvLines(result.body);
    expect(head).toBe("ID,Customer ID,Status,Total");
    const columns = ["id", "customer_id", "status", "total"];
    expect(rows).toEqual(
      lines(
        sql("SELECT id, customer_id, status, total FROM orders ORDER BY total DESC, id"),
        columns,
      ),
    );
  });

  it("of a dashboard card keeps the dashboard's filters and the person's row policies", async () => {
    const card = await download(world.clients.viewer, runRoutes.downloadCard, {
      params: { id: world.ids.dashboard, cardId: world.ids.cards.byStatus },
      body: {
        format: "csv",
        ...(await cardAt(world.ids.dashboard, world.ids.cards.byStatus)),
        sort: [{ column: "count", direction: "desc" }],
      },
    });
    expect(card.status).toBe(200);
    expect(csvLines(card.body)).toEqual([
      "Status,Count",
      ...lines(
        sql("SELECT status, count(*) AS n FROM orders GROUP BY status ORDER BY n DESC, status"),
        ["status", "n"],
      ),
    ]);
    const id = world.ids.questions.byCountryVia;
    const regional = await download(world.clients.regional, runRoutes.downloadQuestion, {
      params: { id },
      body: {
        format: "jsonl",
        revision: await questionAt(id),
        sort: [{ column: "country", direction: "desc" }],
      },
    });
    expect(regional.status).toBe(200);
    const countries = regional.body
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as Row)["Customer → Country"]);
    expect(countries).toEqual([world.country]);
  });

  it("of SQL reads the columns its run sealed, and never the page's", async () => {
    const text = "SELECT id, status, total FROM orders WHERE id <= 500";
    const query = world.native(text);
    const limits = world.server.services.pipeline.limits;
    const before = limits.maxRows;
    limits.maxRows = 120;
    let sealed: string | undefined;
    try {
      const events = await runEvents(world.clients.analyst, runRoutes.adHoc, { body: { query } });
      const result = events.find((event) => event.type === "result");
      sealed = result?.type === "result" ? result.result.sealedColumns : undefined;
    } finally {
      limits.maxRows = before;
    }
    if (sealed === undefined) throw new Error("The answer carries no columns.");
    const sort = [{ column: "status", direction: "asc" as const }];
    const file = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query, format: "csv", sort, columns: sealed },
    });
    expect(file.status).toBe(200);
    // No key, so rows that tie on the status go by every column after it.
    expect(csvLines(file.body)).toEqual([
      "id,status,total",
      ...lines(sql(`${text} ORDER BY status, id, total`), ["id", "status", "total"]),
    ]);
    // Without them, and with another person's.
    for (const [client, columns] of [
      [world.clients.analyst, undefined],
      [world.clients.admin, sealed],
    ] as const) {
      const refused = await download(client, runRoutes.downloadAdHoc, {
        body: { query, format: "csv", sort, ...(columns ? { columns } : {}) },
      });
      expect(refused.status).toBe(400);
      expect(refused.json).toMatchObject({
        error: { code: "invalid-request", message: expect.stringMatching(/Run this SQL once/) },
      });
    }
  });

  it("is refused as a window in that order would be, before the file starts", async () => {
    const id = world.ids.questions.plainOrders;
    const unknown = await download(world.clients.viewer, runRoutes.downloadQuestion, {
      params: { id },
      body: {
        format: "csv",
        revision: await questionAt(id),
        sort: [{ column: "no_such_column", direction: "asc" }],
      },
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json).toMatchObject({ error: { code: "invalid-request" } });
    // A limit of the question's own that picks its rows in no particular order.
    const picked = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
      body: {
        query: { ...world.table("orders"), stages: [{ limit: 50 }] },
        format: "csv",
        sort: [{ column: "total", direction: "asc" }],
      },
    });
    expect(picked.json).toMatchObject({
      error: { code: "unsupported", details: { reading: "limited" } },
    });
  });
});

describe("who may download in the order on screen", () => {
  /** What each route is asked for, and the order on screen it is asked in. */
  const ASKED = {
    saved: { column: "total" },
    finance: { column: "count" },
    card: { column: "count" },
    financeCard: { column: "count" },
    adHoc: { column: "total" },
  } as const;
  type Asked = keyof typeof ASKED;
  const ALL = Object.keys(ASKED) as Asked[];

  /** `ok` for a file, or the code it was refused with. */
  async function outcome(who: Person, asked: Asked, sorted: boolean): Promise<string> {
    const sort = sorted ? { sort: [{ column: ASKED[asked].column, direction: "desc" }] } : {};
    const { questions, cards } = world.ids;
    const question = async (id: string) =>
      download(world.clients[who], runRoutes.downloadQuestion, {
        params: { id },
        body: { format: "csv", revision: await questionAt(id), ...sort },
      });
    const card = async (cardId: string) =>
      download(world.clients[who], runRoutes.downloadCard, {
        params: { id: world.ids.dashboard, cardId },
        body: { format: "csv", ...(await cardAt(world.ids.dashboard, cardId)), ...sort },
      });
    const answer =
      asked === "saved"
        ? await question(questions.plainOrders)
        : asked === "finance"
          ? await question(questions.finance)
          : asked === "card"
            ? await card(cards.byStatus)
            : asked === "financeCard"
              ? await card(cards.finance)
              : await download(world.clients[who], runRoutes.downloadAdHoc, {
                  body: { query: world.table("orders"), format: "csv", ...sort },
                });
    if (answer.status === 200) return "ok";
    const code = (answer.json as { error?: { code?: string } } | null)?.error?.code;
    return code ?? `status ${answer.status}`;
  }

  // Expected outcome of each, in the order of ALL: a question, one in Finance (only
  // analysts may open it), a card, a card of the Finance question, and the orders table.
  // A card's download, like a question's, answers a question someone may not open as not there.
  const table: [Person, string[]][] = [
    ["admin", ["ok", "ok", "ok", "ok", "ok"]],
    ["analyst", ["ok", "ok", "ok", "ok", "ok"]],
    ["builder", ["ok", "not-found", "ok", "not-found", "ok"]],
    // `view` only: what is saved, never what the client composed.
    ["viewer", ["ok", "not-found", "ok", "not-found", "forbidden"]],
    ["contentOnly", ["forbidden", "not-found", "forbidden", "not-found", "not-found"]],
    ["dataOnly", ["not-found", "not-found", "not-found", "not-found", "ok"]],
    ["nobody", ["not-found", "not-found", "not-found", "not-found", "not-found"]],
  ];
  for (const [who, expected] of table) {
    it(`${who}: ${expected.join(", ")}, sorted or not`, async () => {
      const want = Object.fromEntries(ALL.map((asked, i) => [asked, expected[i]]));
      for (const sorted of [true, false]) {
        const got: Record<string, string> = {};
        for (const asked of ALL) got[asked] = await outcome(who, asked, sorted);
        expect({ sorted, ...got }).toEqual({ sorted, ...want });
      }
    });
  }
});

describe("a download's file name", () => {
  it("keeps the name for browsers that read UTF-8, and a safe one for the others", () => {
    expect(attachment('Ventes d’été: "Q3"/Nord', "csv")).toBe(
      `attachment; filename="Ventes d__t_ Q3 Nord.csv"; filename*=UTF-8''${encodeURIComponent("Ventes d’été Q3 Nord.csv")}`,
    );
    expect(attachment("   ", "jsonl")).toContain('filename="Download.jsonl"');
  });

  it("is cut at a character, not within one", () => {
    const most = "a".repeat(118);
    expect(attachment(`${most}😀😀`, "xlsx")).toContain(
      `filename*=UTF-8''${most}${encodeURIComponent("😀")}.xlsx`,
    );
    expect(attachment(`${most}a😀`, "xlsx")).toContain(`filename*=UTF-8''${most}a.xlsx`);
  });
});

describe("a card a filter no longer fits", () => {
  it("is not downloaded unfiltered", async () => {
    const question = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: { name: "Statuses", collectionId: world.ids.shared, query: world.table("orders") },
      })
    ).id;
    const created = await world.clients.admin.ok(dashboardRoutes.create, {
      body: { name: "To download", collectionId: world.ids.shared },
    });
    const cardId = newId();
    await world.clients.admin.ok(dashboardRoutes.save, {
      params: { id: created.id },
      body: {
        revision: created.revision,
        name: "To download",
        description: null,
        parameters: [{ id: "status", name: "Status", slug: "status", type: "text" }],
        tabs: [],
        cards: [
          {
            id: cardId,
            tabId: null,
            kind: "question",
            questionId: question,
            x: 0,
            y: 0,
            w: 4,
            h: 4,
            wiring: [
              {
                parameterId: "status",
                target: { type: "column", stage: 0, column: col("status") },
              },
            ],
          },
        ],
      },
    });
    const current = await world.clients.admin.ok(questionRoutes.get, { params: { id: question } });
    await world.clients.admin.ok(questionRoutes.update, {
      params: { id: question },
      body: { revision: current.revision, query: world.table("products") },
    });
    const result = await download(world.clients.admin, runRoutes.downloadCard, {
      params: { id: created.id, cardId },
      body: {
        format: "csv",
        ...(await cardAt(created.id, cardId)),
        parameters: { status: "Shipped" },
      },
    });
    expect(result.status).toBe(422);
    expect(result.json).toMatchObject({
      error: { code: "invalid-query", details: { parameterId: "status" } },
    });
  });
});

describe("a download for a revision", () => {
  it("is refused once what it names has changed, saying so, and goes on at the new one", async () => {
    const { admin, viewer } = world.clients;
    const question = await admin.ok(questionRoutes.create, {
      body: { name: "Changing", collectionId: world.ids.shared, query: world.table("orders") },
    });
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Changing board", collectionId: world.ids.shared },
    });
    const cardId = newId();
    const saved = await admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        revision: board.revision,
        name: "Changing board",
        description: null,
        parameters: [],
        tabs: [],
        cards: [
          {
            id: cardId,
            tabId: null,
            kind: "question",
            questionId: question.id,
            x: 0,
            y: 0,
            w: 4,
            h: 4,
          },
        ],
      },
    });
    const shown = await cardAt(board.id, cardId);
    expect(shown).toEqual({ revision: saved.revision, questionRevision: question.revision });
    const ofQuestion = (revision: number) =>
      download(viewer, runRoutes.downloadQuestion, {
        params: { id: question.id },
        body: { format: "csv", revision },
      });
    const ofCard = (revisions: { revision: number; questionRevision: number }) =>
      download(viewer, runRoutes.downloadCard, {
        params: { id: board.id, cardId },
        body: { format: "csv", ...revisions },
      });
    expect((await ofQuestion(question.revision)).status).toBe(200);
    expect((await ofCard(shown)).status).toBe(200);

    // Someone changes the question: what was shown is not what would be downloaded.
    const changed = await admin.ok(questionRoutes.update, {
      params: { id: question.id },
      body: { revision: question.revision, query: world.table("products") },
    });
    const stale = await ofQuestion(question.revision);
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({
      error: {
        code: "conflict",
        message: "This question changed since you opened it. Reload it to download what it is now.",
      },
    });
    const staleCard = await ofCard(shown);
    expect(staleCard.json).toMatchObject({
      error: {
        code: "conflict",
        message:
          "This card's question changed since you opened the dashboard. Reload it to download what it shows now.",
      },
    });
    expect((await ofQuestion(changed.revision)).status).toBe(200);
    expect((await ofCard({ ...shown, questionRevision: changed.revision })).status).toBe(200);

    // Someone saves the dashboard.
    await admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        revision: saved.revision,
        name: "Changing board, renamed",
        description: null,
        parameters: [],
        tabs: [],
        cards: [
          {
            id: cardId,
            tabId: null,
            kind: "question",
            questionId: question.id,
            x: 0,
            y: 0,
            w: 4,
            h: 4,
          },
        ],
      },
    });
    const staleBoard = await ofCard({ ...shown, questionRevision: changed.revision });
    expect(staleBoard.json).toMatchObject({
      error: {
        code: "conflict",
        message:
          "This dashboard changed since you opened it. Reload it to download what it shows now.",
      },
    });
    // The question and the dashboard are read in a turn of the person's: with none to take and
    // no line to wait in, the turn is what refuses them, before either is read.
    const limits = world.server.services.pipeline.limits;
    const before = { perUser: limits.perUser, userTurnQueueLength: limits.userTurnQueueLength };
    Object.assign(limits, { perUser: 0, userTurnQueueLength: 0 });
    try {
      expect((await ofQuestion(question.revision)).json).toMatchObject({
        error: { code: "rate-limited" },
      });
      expect((await ofCard(shown)).json).toMatchObject({ error: { code: "rate-limited" } });
    } finally {
      Object.assign(limits, before);
    }
    // Nothing was recorded as downloaded for the refusals.
    const recorded = await downloads();
    expect(recorded.filter((run) => run.questionId === question.id)).toHaveLength(4);
  });
});

it("ends a download before a row too large to write, without reducing the file budget", async () => {
  const limits = world.server.services.pipeline.limits;
  const previous = limits.downloadMaxRowBytes;
  limits.downloadMaxRowBytes = 100;
  try {
    const query = world.native(
      "SELECT printf('%070d', 1) AS a UNION ALL SELECT printf('%070d', 2) UNION ALL SELECT printf('%0100d', 3)",
    );
    for (const format of ["csv", "jsonl"]) {
      const result = await download(world.clients.analyst, runRoutes.downloadAdHoc, {
        body: { query, format },
      });
      expect(result.status).toBe(200);
      expect(result.body.trim().split("\n")).toHaveLength(format === "csv" ? 3 : 2);
    }
  } finally {
    limits.downloadMaxRowBytes = previous;
  }
});
