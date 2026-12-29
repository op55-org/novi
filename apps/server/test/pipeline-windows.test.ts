import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  dashboardRoutes,
  datasourceRoutes,
  type ErrorBody,
  lit,
  metadataRoutes,
  newId,
  type ParameterValues,
  pivotColumns,
  type Query,
  type QueryColumn,
  questionRoutes,
  type ResultSet,
  type RunEvent,
  resultRows,
  runEventSchema,
  runRoutes,
  type StructuredQuery,
  type TableView,
  userRoutes,
  type ViewGroupValue,
  type ViewWindow,
  type ViewWindowEnd,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutions } from "../src/db/schema.ts";
import { readerOf, sealColumns, writtenStatement } from "../src/pipeline/readings.ts";
import {
  buildSampleWorld,
  type Person,
  rawRequest,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import { changePerson, changeSource, type TestClient } from "./support/server.ts";
import { readField } from "./support/tables.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * A table read on from the database a window at a time ("Large tables" in
 * the architecture), on each run route beside the run it stands for: a
 * saved question, a dashboard card under its filters, and a query the
 * client composed. Windows read together are the whole answer, in the
 * order asked; a window answers only what the whole run would, to whom it
 * would; a reading and its places open only for what they were given for;
 * and one person scrolling costs nobody else their turn.
 */

/** Orders of the first 300 customers: 1,730 rows, fewer than a run shows, with up to 34 of one customer. */
const CUSTOMERS = 300;

/** Customers, the last first; a customer's orders by their key. */
const BY_CUSTOMER: TableView = {
  version: 1,
  sort: [{ column: "customer_id", direction: "desc" }],
};

type Row = Record<string, string | number | boolean | null>;
type Refusal = ErrorBody["error"];
type Outcome = { result: ResultSet } | { error: Refusal };
interface Answer {
  result: ResultSet;
  end: ViewWindowEnd;
}
type Route = "question" | "card" | "query";
const ROUTES: Route[] = ["question", "card", "query"];

/** What a table on one route reads: the whole run, and windows of it. */
interface Target {
  whole(client: TestClient): Promise<RunEvent[]>;
  window(
    client: TestClient,
    view: TableView,
    window: ViewWindow,
    reading: string | null,
    options?: { fresh?: boolean },
  ): Promise<RunEvent[]>;
}

/** A window of rows, from the top or after a place. */
const rowsAfter = (
  after: string | null,
  limit: number,
  skip = 0,
  parent: ViewGroupValue[] = [],
): ViewWindow => ({ part: "rows", parent, after, skip, limit });

/** A whole run's answer: its result, or its refusal. */
function outcome(events: RunEvent[]): Outcome {
  const error = events.find((event) => event.type === "error");
  if (error?.type === "error") return { error: error.error as Refusal };
  const result = events.find((event) => event.type === "result");
  if (result?.type === "result") return { result: result.result };
  throw new Error(`Neither a result nor an error: ${JSON.stringify(events)}`);
}

/** A window's answer, or its refusal. */
function windowOutcome(events: RunEvent[]): Answer | { error: Refusal } {
  const error = events.find((event) => event.type === "error");
  if (error?.type === "error") return { error: error.error as Refusal };
  const result = events.find((event) => event.type === "result");
  const end = events.find((event) => event.type === "window");
  if (result?.type !== "result" || end?.type !== "window") {
    throw new Error(`A window without its answer: ${JSON.stringify(events)}`);
  }
  const { type: _type, ...rest } = end;
  return { result: result.result, end: rest };
}

/** A window's answer; fails the test where it was refused. */
function answerOf(events: RunEvent[]): Answer {
  const answered = windowOutcome(events);
  if ("error" in answered) throw new Error(`The window was refused: ${JSON.stringify(answered)}`);
  return answered;
}

/** A window's refusal; fails the test where it answered. */
function refusalOf(events: RunEvent[]): Refusal {
  const answered = windowOutcome(events);
  if (!("error" in answered))
    throw new Error(`The window answered ${answered.result.rowCount} rows.`);
  return answered.error;
}

/** Every window of a list, read one after another as a person scrolls, or the first refusal. */
async function readAll(
  target: Target,
  client: TestClient,
  view: TableView,
  limit: number,
): Promise<{ rows: Row[]; columns: string[]; answers: Answer[] } | { error: Refusal }> {
  let reading: string | null = null;
  let after: string | null = null;
  const answers: Answer[] = [];
  for (;;) {
    const answered = windowOutcome(
      await target.window(client, view, rowsAfter(after, limit), reading),
    );
    if ("error" in answered) return answered;
    answers.push(answered);
    if (!answered.end.more) break;
    if (answered.end.next === null) throw new Error("A window with more after it gave no place.");
    reading = answered.end.reading.token;
    after = answered.end.next;
    if (answers.length > 500) throw new Error("The list did not end.");
  }
  const columns = answers[0]?.result.columns.map((column) => column.name) ?? [];
  return { rows: answers.flatMap((answer) => resultRows(answer.result)), columns, answers };
}

/** A sealed value with one character of its sealed text changed. */
function tampered(sealed: string): string {
  const at = sealed.length - 10;
  const changed = sealed[at] === "A" ? "B" : "A";
  return `${sealed.slice(0, at)}${changed}${sealed.slice(at + 1)}`;
}

/** Rows as BY_CUSTOMER orders them: the last customer first, a customer's orders by key. */
const byCustomer = (list: Row[]): Row[] =>
  [...list].sort(
    (a, b) => Number(b.customer_id) - Number(a.customer_id) || Number(a.id) - Number(b.id),
  );

let world: SampleWorld;
let small: string;
let board: { id: string; cardId: string };

/** The orders of the first customers, as the small question and its composed twin read them. */
const smallQuery = (): StructuredQuery => ({
  ...world.table("orders"),
  stages: [
    {
      fields: [col("id"), col("customer_id"), col("status"), col("total")],
      filters: [call("<=", [col("customer_id"), lit(CUSTOMERS)])],
    },
  ],
});

/** The sample's rows for an SQL text, for expected answers. */
const sample = (text: string, ...values: (string | number)[]): Row[] =>
  world.sample.prepare(text).all(...values) as Row[];

/** Runs `work` with the server keeping at most `rows` rows of a run, as an answer the limit cuts. */
async function withMaxRows<T>(rows: number, work: () => Promise<T>): Promise<T> {
  const limits = world.server.services.pipeline.limits;
  const before = limits.maxRows;
  limits.maxRows = rows;
  try {
    return await work();
  } finally {
    limits.maxRows = before;
  }
}

const questionAt = async (id: string) =>
  (await world.clients.admin.ok(questionRoutes.get, { params: { id } })).revision;

/** The board's revision now, and its card's question's. */
async function cardAt() {
  const read = await world.clients.admin.ok(dashboardRoutes.get, { params: { id: board.id } });
  const card = read.cards.find((each) => each.id === board.cardId);
  const question = card?.kind === "question" && card.question.available ? card.question : null;
  return { revision: read.revision, questionRevision: question?.revision ?? 1 };
}

/** The table of the small question on `route`, under `values` where it has filters. */
async function target(route: Route, values: ParameterValues = {}): Promise<Target> {
  switch (route) {
    case "question": {
      const revision = await questionAt(small);
      return {
        whole: (client) =>
          runEvents(client, runRoutes.question, { params: { id: small }, body: {} }),
        window: (client, view, window, reading, options = {}) =>
          runEvents(client, runRoutes.questionWindow, {
            params: { id: small },
            body: { revision, view, window, reading, ...options },
          }),
      };
    }
    case "card": {
      const revisions = await cardAt();
      return {
        whole: (client) =>
          runEvents(client, runRoutes.dashboard, {
            params: { id: board.id },
            body: { cardIds: [board.cardId], parameters: values },
          }),
        window: (client, view, window, reading, options = {}) =>
          runEvents(client, runRoutes.cardWindow, {
            params: { id: board.id, cardId: board.cardId },
            body: { ...revisions, parameters: values, view, window, reading, ...options },
          }),
      };
    }
    case "query": {
      const query = smallQuery();
      return {
        whole: (client) => runEvents(client, runRoutes.adHoc, { body: { query } }),
        window: (client, view, window, reading, options = {}) =>
          runEvents(client, runRoutes.queryWindow, {
            body: { query, view, window, reading, ...options },
          }),
      };
    }
  }
}

beforeAll(async () => {
  world = await buildSampleWorld();
  const admin = world.clients.admin;
  small = (
    await admin.ok(questionRoutes.create, {
      body: {
        name: "First customers' orders",
        collectionId: world.ids.shared,
        query: smallQuery(),
      },
    })
  ).id;
  const dashboard = await admin.ok(dashboardRoutes.create, {
    body: { name: "Windows", collectionId: world.ids.shared },
  });
  const cardId = newId();
  await admin.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      revision: dashboard.revision,
      name: "Windows",
      description: null,
      parameters: [
        {
          id: "status",
          name: "Status",
          slug: "status",
          type: "text",
          values: { source: "targets" },
        },
      ],
      tabs: [],
      cards: [
        {
          id: cardId,
          tabId: null,
          kind: "question",
          questionId: small,
          x: 0,
          y: 0,
          w: 4,
          h: 4,
          wiring: [
            {
              parameterId: "status",
              target: { type: "column", stage: 0, column: col("status") },
            },
          ] as never,
        },
      ],
    },
  });
  board = { id: dashboard.id, cardId };
});
afterAll(() => world?.stop());

describe("a table read in windows", () => {
  it.each(ROUTES)(
    "%s: is the whole answer, in the order asked, across ties at windows' edges",
    async (route) => {
      const table = await target(route);
      const whole = outcome(await table.whole(world.clients.admin));
      if (!("result" in whole)) throw new Error(JSON.stringify(whole));
      expect(whole.result.truncated).toBe(false);
      // 1,730 rows in windows of 97: most windows end inside one customer's orders.
      const read = await readAll(table, world.clients.admin, BY_CUSTOMER, 97);
      if ("error" in read) throw new Error(JSON.stringify(read.error));
      expect(read.answers).toHaveLength(Math.ceil(1730 / 97));
      expect(read.columns).toEqual(whole.result.columns.map((column) => column.name));
      expect(read.rows).toEqual(byCustomer(resultRows(whole.result)));
      expect(read.rows.map((row) => row.id)).toEqual(
        sample(
          "SELECT id FROM orders WHERE customer_id <= ? ORDER BY customer_id DESC, id",
          CUSTOMERS,
        ).map((row) => row.id),
      );
      // One reading throughout: it began once, and each window's record names it.
      const started = new Set(read.answers.map((answer) => answer.end.reading.startedAt));
      expect(started.size).toBe(1);
    },
  );

  it("of a card, under the dashboard's filters", async () => {
    const table = await target("card", { status: "Returned" });
    const read = await readAll(table, world.clients.viewer, BY_CUSTOMER, 40);
    if ("error" in read) throw new Error(JSON.stringify(read.error));
    const expected = sample(
      "SELECT id FROM orders WHERE customer_id <= ? AND status = 'Returned' ORDER BY customer_id DESC, id",
      CUSTOMERS,
    );
    expect(expected.length).toBeGreaterThan(40);
    expect(read.rows.map((row) => row.id)).toEqual(expected.map((row) => row.id));
    expect(new Set(read.rows.map((row) => row.status))).toEqual(new Set(["Returned"]));
  });

  it("of a saved question written in SQL, with the columns its run remembered", async () => {
    const view: TableView = { version: 1, sort: [{ column: "orders", direction: "asc" }] };
    const revision = await questionAt(world.ids.questions.native);
    const table: Target = {
      whole: (client) =>
        runEvents(client, runRoutes.question, {
          params: { id: world.ids.questions.native },
          body: {},
        }),
      window: (client, view, window, reading) =>
        runEvents(client, runRoutes.questionWindow, {
          params: { id: world.ids.questions.native },
          body: { revision, view, window, reading },
        }),
    };
    const read = await readAll(table, world.clients.viewer, view, 2);
    if ("error" in read) throw new Error(JSON.stringify(read.error));
    expect(read.answers.length).toBe(3);
    expect(read.rows).toEqual(
      sample("SELECT status, count(*) AS orders FROM orders GROUP BY status ORDER BY orders"),
    );
  });

  it("of SQL composed in the editor, with the columns its run read, sealed, and never the page's", async () => {
    const query = world.native("SELECT id, status, total FROM orders WHERE id <= 500");
    const view: TableView = {
      version: 1,
      sort: [{ column: "status", direction: "asc" }],
    };
    const ask =
      (sent: string | undefined): Target["window"] =>
      (client, view, window, reading) =>
        runEvents(client, runRoutes.queryWindow, {
          body: { query, ...(sent ? { columns: sent } : {}), view, window, reading },
        });
    await withMaxRows(120, async () => {
      // Cut by the row limit, the answer carries its columns sealed; its windows send them back.
      const whole = outcome(
        await runEvents(world.clients.analyst, runRoutes.adHoc, { body: { query } }),
      );
      if (!("result" in whole)) throw new Error(JSON.stringify(whole));
      const sealed = whole.result.sealedColumns;
      if (sealed === undefined) throw new Error("The answer carries no columns.");
      const table: Target = { whole: async () => [], window: ask(sealed) };
      const read = await readAll(table, world.clients.analyst, view, 120);
      if ("error" in read) throw new Error(JSON.stringify(read.error));
      // No key, so rows that tie on the status go by every column after it.
      expect(read.rows).toEqual(
        sample("SELECT id, status, total FROM orders WHERE id <= 500 ORDER BY status, id, total"),
      );
      const runFirst = {
        code: "invalid-request",
        message: expect.stringMatching(/Run this SQL once/),
      };
      // Without them, with columns the page wrote, with another statement's, and with another person's.
      expect(
        refusalOf(await ask(undefined)(world.clients.analyst, view, rowsAfter(null, 10), null)),
      ).toMatchObject(runFirst);
      const written = JSON.stringify(
        whole.result.columns.map(({ encoding: _e, lossy: _l, nonFinite: _n, ...column }) => ({
          ...column,
          name: column.name === "id" ? "total" : column.name === "total" ? "id" : column.name,
        })),
      );
      expect(
        refusalOf(await ask(written)(world.clients.analyst, view, rowsAfter(null, 10), null)),
      ).toMatchObject(runFirst);
      const other = world.native("SELECT id, status, total FROM orders WHERE id <= 501");
      const otherRun = outcome(
        await runEvents(world.clients.analyst, runRoutes.adHoc, { body: { query: other } }),
      );
      if (!("result" in otherRun)) throw new Error(JSON.stringify(otherRun));
      expect(
        refusalOf(
          await ask(otherRun.result.sealedColumns)(
            world.clients.analyst,
            view,
            rowsAfter(null, 10),
            null,
          ),
        ),
      ).toMatchObject(runFirst);
      expect(
        refusalOf(await ask(sealed)(world.clients.admin, view, rowsAfter(null, 10), null)),
      ).toMatchObject(runFirst);
      // An answer the limit did not cut carries none: its table does not read on.
      const small = outcome(
        await runEvents(world.clients.analyst, runRoutes.adHoc, {
          body: { query: world.native("SELECT id FROM orders WHERE id <= 3") },
        }),
      );
      expect("result" in small && small.result.sealedColumns).toBeUndefined();
    });
  });

  it("of a saved question in SQL with a tag, for its editor and a viewer, under each value", async () => {
    const text = "SELECT id, status, total FROM orders WHERE status = {{status}}";
    const id = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "Orders of a status, in SQL",
          collectionId: world.ids.shared,
          query: world.native(text, [{ name: "status", kind: "value", type: "text" }]),
        },
      })
    ).id;
    const revision = await questionAt(id);
    const view: TableView = { version: 1, sort: [{ column: "id", direction: "desc" }] };
    await withMaxRows(20, async () => {
      for (const who of ["admin", "viewer"] as const) {
        const sealedOf: Record<string, string> = {};
        for (const status of ["Shipped", "Processing"]) {
          const parameters = { status };
          const whole = outcome(
            await runEvents(world.clients[who], runRoutes.question, {
              params: { id },
              body: { parameters },
            }),
          );
          if (!("result" in whole)) throw new Error(JSON.stringify(whole));
          // In no order of its own: it reads on once a header sorts it.
          expect(whole.result).toMatchObject({ truncated: true, readsOn: { code: "no-order" } });
          const sealed = whole.result.sealedColumns;
          if (sealed === undefined) throw new Error("The answer carries no columns.");
          sealedOf[status] = sealed;
          const table: Target = {
            whole: async () => [],
            window: (client, view, window, reading) =>
              runEvents(client, runRoutes.questionWindow, {
                params: { id },
                body: { revision, parameters, columns: sealed, view, window, reading },
              }),
          };
          const read = await readAll(table, world.clients[who], view, 20);
          if ("error" in read) throw new Error(JSON.stringify({ who, status, ...read.error }));
          expect({ who, status, rows: read.rows }).toEqual({
            who,
            status,
            rows: sample(
              "SELECT id, status, total FROM orders WHERE status = ? ORDER BY id DESC",
              status,
            ),
          });
        }
        // Columns sealed under one value are not another's.
        expect(
          refusalOf(
            await runEvents(world.clients[who], runRoutes.questionWindow, {
              params: { id },
              body: {
                revision,
                parameters: { status: "Processing" },
                columns: sealedOf.Shipped,
                view,
                window: rowsAfter(null, 10),
                reading: null,
              },
            }),
          ),
        ).toMatchObject({
          code: "invalid-request",
          message: expect.stringMatching(/Run this SQL once/),
        });
      }
    });
  });

  it("in groups, a group's rows, and totals, each counted in the database", async () => {
    const table = await target("question");
    const view: TableView = {
      version: 1,
      sort: [{ column: "id", direction: "desc" }],
      groups: {
        by: [{ kind: "value", column: "status" }],
        aggregates: [
          { name: "orders", of: { kind: "rows" } },
          { name: "last", of: { kind: "column", function: "max", column: "customer_id" } },
        ],
        sort: [],
      },
      totals: [
        { name: "customers", of: { kind: "column", function: "max", column: "customer_id" } },
      ],
    };
    const expected = sample(
      "SELECT status, count(*) AS orders, max(customer_id) AS last FROM orders WHERE customer_id <= ? GROUP BY status ORDER BY status",
      CUSTOMERS,
    );
    // Groups two at a time, as a person scrolls them.
    const groups: Row[] = [];
    const counts: number[] = [];
    let after: string | null = null;
    let reading: string | null = null;
    for (;;) {
      const answer = answerOf(
        await table.window(
          world.clients.viewer,
          view,
          { part: "groups", parent: [], after, skip: 0, limit: 2 },
          reading,
        ),
      );
      groups.push(...resultRows(answer.result));
      counts.push(...(answer.end.groups?.rows ?? []));
      if (!answer.end.more) break;
      after = answer.end.next;
      reading = answer.end.reading.token;
    }
    expect(groups).toEqual(expected);
    expect(counts).toEqual(expected.map((row) => row.orders));
    // A group's rows, in the view's order.
    const returned = answerOf(
      await table.window(
        world.clients.viewer,
        view,
        rowsAfter(null, 1000, 0, ["Returned"]),
        reading,
      ),
    );
    expect(resultRows(returned.result).map((row) => row.id)).toEqual(
      sample(
        "SELECT id FROM orders WHERE customer_id <= ? AND status = 'Returned' ORDER BY id DESC",
        CUSTOMERS,
      ).map((row) => row.id),
    );
    const totals = answerOf(
      await table.window(world.clients.viewer, view, { part: "totals" }, reading),
    );
    const [last] = sample(
      "SELECT max(customer_id) AS last FROM orders WHERE customer_id <= ?",
      CUSTOMERS,
    );
    expect(resultRows(totals.result)).toEqual([{ __rows: 1730, customers: last?.last }]);
    expect(totals.end).toMatchObject({ more: false, next: null });
  });

  it("names each window's reading in its record, and a new reading anew", async () => {
    const table = await target("question");
    const before = new Set(
      (await world.server.services.db.select().from(queryExecutions)).map((row) => row.id),
    );
    const read = await readAll(table, world.clients.viewer, BY_CUSTOMER, 500);
    if ("error" in read) throw new Error(JSON.stringify(read.error));
    await readAll(table, world.clients.viewer, BY_CUSTOMER, 1000);
    const recorded = (await world.server.services.db.select().from(queryExecutions)).filter(
      (row) => !before.has(row.id),
    );
    const readings = new Map<string, number>();
    for (const row of recorded) {
      expect(row.readingId).not.toBeNull();
      readings.set(row.readingId ?? "", (readings.get(row.readingId ?? "") ?? 0) + 1);
    }
    expect([...readings.values()].sort()).toEqual([2, 4]);
  });

  it("is kept and served from the cache as a run is, and Refresh reads it fresh", async () => {
    await changeSource(world.clients.admin, world.ids.source, { cacheTtlSeconds: 600 });
    try {
      const table = await target("question");
      const first = answerOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 50), null),
      );
      const again = answerOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 50), null),
      );
      expect(again.result.fromCache).toBe(true);
      expect(resultRows(again.result)).toEqual(resultRows(first.result));
      const fresh = answerOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 50), null, {
          fresh: true,
        }),
      );
      expect(fresh.result.fromCache).toBe(false);
    } finally {
      await changeSource(world.clients.admin, world.ids.source, { cacheTtlSeconds: null });
    }
  });
});

describe("a result the row limit cut", () => {
  it("says whether its table reads on, in the order its rows came in, or why not", async () => {
    const plain = await runEvents(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.plainOrders },
      body: {},
    });
    const whole = outcome(plain);
    if (!("result" in whole)) throw new Error(JSON.stringify(whole));
    // One table read whole, with no condition, on an engine whose key's order costs nothing,
    // and whose text is equal only when it is the same text (SQLite's dialect says so).
    expect(whole.result).toMatchObject({
      truncated: true,
      readsOn: true,
      textEquality: "identical",
    });
    // Under a row policy, that order is not free: its rows are some rows, until a header sorts them.
    const limits = world.server.services.pipeline.limits;
    const rows = limits.defaultRows;
    limits.defaultRows = 100;
    try {
      const regional = outcome(
        await runEvents(world.clients.regional, runRoutes.question, {
          params: { id: world.ids.questions.plainOrders },
          body: {},
        }),
      );
      if (!("result" in regional)) throw new Error(JSON.stringify(regional));
      expect(regional.result).toMatchObject({
        truncated: true,
        someRows: { of: null },
        readsOn: { code: "no-order" },
      });
    } finally {
      limits.defaultRows = rows;
    }
    const sql = outcome(
      await runEvents(world.clients.analyst, runRoutes.adHoc, {
        body: { query: world.native("SELECT id, status FROM orders") },
      }),
    );
    if (!("result" in sql)) throw new Error(JSON.stringify(sql));
    expect(sql.result).toMatchObject({
      truncated: true,
      readsOn: { code: "no-order" },
      textEquality: "identical",
    });
    // An answer that holds every row says nothing of reading on.
    const table = await target("question");
    const small = outcome(await table.whole(world.clients.viewer));
    if (!("result" in small)) throw new Error(JSON.stringify(small));
    expect(small.result.readsOn).toBeUndefined();
    expect(small.result.textEquality).toBeUndefined();
  });
});

const PIVOT: TableView = {
  version: 1,
  sort: [],
  pivot: {
    by: [{ kind: "value", column: "customer_id" }],
    across: { kind: "value", column: "status" },
    aggregates: [
      { name: "n", of: { kind: "rows" } },
      { name: "amount", of: { kind: "column", function: "sum", column: "total" } },
    ],
    sort: [],
    acrossOrder: "asc",
    maxKeys: 8,
    totals: { row: true, columns: true },
  },
};
const ACROSS: ViewWindow = { part: "across", limit: 8, skip: 0, after: null };
const labelsOf = (answer: Answer) =>
  resultRows(answer.result).map((row) => row[pivotColumns.key] ?? null);

describe("access, as a table", () => {
  /**
   * Who reads the small question's table on each route: everyone, their own
   * customers' orders (under a row policy), or a refusal by its code. A
   * window answers exactly what the whole run does.
   */
  const ACCESS: [Person, Record<Route, "all" | "theirs" | string>][] = [
    ["admin", { question: "all", card: "all", query: "all" }],
    ["viewer", { question: "all", card: "all", query: "forbidden" }],
    ["builder", { question: "all", card: "all", query: "all" }],
    ["regional", { question: "theirs", card: "theirs", query: "theirs" }],
    ["ordersOnly", { question: "all", card: "all", query: "all" }],
    ["contentOnly", { question: "forbidden", card: "forbidden", query: "not-found" }],
    ["dataOnly", { question: "not-found", card: "not-found", query: "all" }],
    ["nobody", { question: "not-found", card: "not-found", query: "not-found" }],
  ];

  const theirs = () =>
    sample(
      `SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id
       WHERE o.customer_id <= ? AND c.country = ? ORDER BY o.customer_id DESC, o.id`,
      CUSTOMERS,
      world.country,
    ).map((row) => row.id);

  for (const route of ROUTES) {
    it.each(ACCESS)(`pivot on ${route} as %s`, async (who, expected) => {
      const table = await target(route);
      const client = world.clients[who];
      const first = windowOutcome(await table.window(client, PIVOT, ACROSS, null));
      const allowed = expected[route];
      if (allowed !== "all" && allowed !== "theirs") {
        expect("error" in first ? first.error.code : "answered").toBe(allowed);
        return;
      }
      if ("error" in first) throw new Error(JSON.stringify(first.error));
      const keys = labelsOf(first);
      const token = first.end.reading.token;
      const totals = answerOf(await table.window(client, PIVOT, { part: "totals" }, token));
      const rows = answerOf(
        await table.window(
          client,
          PIVOT,
          { part: "pivot", keys, last: true, limit: 1000, skip: 0, after: null },
          token,
        ),
      );
      const expectedCount = allowed === "all" ? 1730 : theirs().length;
      expect(resultRows(totals.result)[0]?.[pivotColumns.records]).toBe(expectedCount);
      expect(resultRows(totals.result)[0]?.[pivotColumns.total(0)]).toBe(expectedCount);
      expect(
        resultRows(rows.result).reduce((n, row) => n + Number(row[pivotColumns.total(0)]), 0),
      ).toBe(expectedCount);
      const whole = outcome(await table.whole(client));
      if ("error" in whole) throw new Error(JSON.stringify(whole.error));
      const orders = resultRows(whole.result);
      const customers = new Set(orders.map((row) => row.customer_id)).size;
      expect(resultRows(totals.result)[0]?.[pivotColumns.rows]).toBe(customers);
      expect(keys).toEqual([...new Set(orders.map((row) => row.status))].sort());
      for (const row of resultRows(rows.result)) {
        const own = orders.filter((order) => order.customer_id === row[pivotColumns.key]);
        expect(own.length).toBeGreaterThan(0);
        expect(row[pivotColumns.members]).toBe(own.length);
        expect(row[pivotColumns.rows]).toBe(customers);
        expect(row[pivotColumns.records]).toBe(expectedCount);
        for (const [i, key] of keys.entries()) {
          const matching = own.filter((order) => order.status === key);
          expect(row[pivotColumns.cell(i, 0)]).toBe(matching.length);
        }
      }
    });
    it.each(ACCESS)(`${route}: %s`, async (who, expected) => {
      const table = await target(route);
      const client = world.clients[who];
      const whole = outcome(await table.whole(client));
      const read = await readAll(table, client, BY_CUSTOMER, 300);
      const answer = expected[route];
      if (answer !== "all" && answer !== "theirs") {
        expect("error" in whole ? whole.error.code : "answered").toBe(answer);
        expect("error" in read ? read.error.code : "answered").toBe(answer);
        return;
      }
      if ("error" in whole) throw new Error(JSON.stringify(whole.error));
      if ("error" in read) throw new Error(JSON.stringify(read.error));
      expect(read.columns).toEqual(whole.result.columns.map((column) => column.name));
      expect(read.rows).toEqual(byCustomer(resultRows(whole.result)));
      const ids = read.rows.map((row) => row.id);
      if (answer === "theirs") expect(ids).toEqual(theirs());
      else expect(ids).toHaveLength(1730);
    });
  }

  it("takes six measures under 64 keys and still totals the keys left out", async () => {
    if (!PIVOT.pivot) throw new Error("No pivot");
    const view: TableView = {
      ...PIVOT,
      pivot: {
        ...PIVOT.pivot,
        by: [{ kind: "value", column: "status" }],
        across: { kind: "value", column: "customer_id" },
        aggregates: Array.from({ length: 6 }, (_, i) => ({
          name: `m${i}`,
          of: { kind: "column", column: "total", function: "sum" },
        })),
        maxKeys: 64,
      },
    };
    const client = world.clients.viewer;
    const table = await target("question");
    const first = answerOf(
      await table.window(client, view, { part: "across", limit: 64, skip: 0, after: null }, null),
    );
    const keys = labelsOf(first);
    expect(keys).toHaveLength(64);
    expect(first.end.more).toBe(true);
    const token = first.end.reading.token;
    const rows = answerOf(
      await table.window(
        client,
        view,
        { part: "pivot", keys, limit: 20, skip: 0, after: null },
        token,
      ),
    );
    expect(rows.result.columns).toHaveLength(6 + 64 * 7 + 6);
    const statuses = sample(
      "SELECT status, COUNT(*) AS n FROM orders WHERE customer_id <= ? GROUP BY status",
      CUSTOMERS,
    );
    const records = statuses.reduce((sum, row) => sum + Number(row.n), 0);
    expect(resultRows(rows.result)).toHaveLength(statuses.length);
    for (const row of resultRows(rows.result)) {
      const status = statuses.find((s) => s.status === row[pivotColumns.key]);
      expect(row[pivotColumns.members]).toBe(status?.n);
      expect(row[pivotColumns.rows]).toBe(statuses.length);
      expect(row[pivotColumns.records]).toBe(records);
    }
    const totals = answerOf(await table.window(client, view, { part: "totals" }, token));
    const all = resultRows(totals.result)[0];
    expect(all?.[pivotColumns.records]).toBe(records);
    expect(all?.[pivotColumns.rows]).toBe(statuses.length);
    const expected = sample(
      "SELECT SUM(total) AS amount FROM orders WHERE customer_id <= ?",
      CUSTOMERS,
    )[0]?.amount;
    expect(Number(all?.[pivotColumns.across])).toBeGreaterThan(64);
    for (let i = 0; i < 6; i++)
      expect(Number(all?.[pivotColumns.total(i)])).toBeCloseTo(Number(expected));
  });

  it("continues a list of keys across past the row limit only from the sealed place", async () => {
    const client = world.clients.viewer;
    const table = await target("question");
    await withMaxRows(1, async () => {
      const first = answerOf(await table.window(client, PIVOT, ACROSS, null));
      const keys = labelsOf(first);
      let { next, more, reading } = first.end;
      expect(keys).toHaveLength(1);
      expect(more).toBe(true);
      const page = { part: "across" as const, limit: 7, after: null, skip: 0 };
      expect(refusalOf(await table.window(client, PIVOT, page, reading.token)).code).toBe(
        "invalid-request",
      );
      while (more && keys.length < 8) {
        expect(next).toBeTruthy();
        const answer = answerOf(
          await table.window(
            client,
            PIVOT,
            { ...page, limit: 8 - keys.length, after: next },
            reading.token,
          ),
        );
        keys.push(...labelsOf(answer));
        ({ next, more, reading } = answer.end);
      }
      expect(keys.length).toBeGreaterThan(1);
      const totals = answerOf(await table.window(client, PIVOT, { part: "totals" }, reading.token));
      expect(resultRows(totals.result)[0]?.[pivotColumns.across]).toBe(keys.length);
      // Rows named past the limit are said to be missing, to be asked for again.
      const rows = sample("SELECT DISTINCT customer_id AS id FROM orders LIMIT 2");
      const cells = answerOf(
        await table.window(
          client,
          PIVOT,
          { part: "cells", keys, last: true, rows: rows.map(({ id }) => id) } as ViewWindow,
          reading.token,
        ),
      );
      expect([cells.result.rowCount, cells.end.more]).toEqual([1, true]);
    });
  });

  it("reuses a pivot reading after a sort but refuses the other order's place", async () => {
    const table = await target("question");
    const { viewer } = world.clients;
    const first = answerOf(await table.window(viewer, PIVOT, ACROSS, null));
    const keys = labelsOf(first);
    const totals = answerOf(
      await table.window(viewer, PIVOT, { part: "totals" }, first.end.reading.token),
    );
    const page: ViewWindow = { part: "pivot", keys, last: true, after: null, skip: 0, limit: 2 };
    const token = totals.end.reading.token;
    const before = answerOf(await table.window(viewer, PIVOT, page, token));
    if (!PIVOT.pivot || !before.end.next) throw new Error("Expected a place");
    const sorted: TableView = {
      ...PIVOT,
      pivot: {
        ...PIVOT.pivot,
        sort: [{ by: { kind: "total", name: "amount" }, direction: "desc" }],
      },
    };
    const after = answerOf(await table.window(viewer, sorted, page, token));
    expect(after.result.rowCount).toBe(2);
    expect(
      refusalOf(await table.window(viewer, sorted, { ...page, after: before.end.next }, token))
        .code,
    ).toBe("invalid-request");
    expect(
      refusalOf(
        await table.window(
          viewer,
          { ...sorted, pivot: { ...PIVOT.pivot, acrossOrder: "desc" } },
          page,
          token,
        ),
      ).code,
    ).toBe("invalid-request");
  });
  it("keeps a pivot's keys sealed to its person, reading and view, within the bound", async () => {
    const table = await target("question");
    const { viewer, admin } = world.clients;
    const first = answerOf(await table.window(viewer, PIVOT, ACROSS, null));
    const keys = labelsOf(first);
    const token = first.end.reading.token;
    const window: ViewWindow = { part: "pivot", keys, last: true, after: null, skip: 0, limit: 2 };
    expect(refusalOf(await table.window(admin, PIVOT, window, token)).code).toBe("conflict");
    // Other keys, another place among them, or an end they do not have.
    for (const other of [{ keys: keys.slice(1) }, { past: keys[0] }, { last: undefined }])
      expect(
        refusalOf(await table.window(viewer, PIVOT, { ...window, ...other } as ViewWindow, token)),
      ).toMatchObject({ code: "invalid-request" });
    await expect(table.window(viewer, PIVOT, { ...window, limit: 10001 }, token)).rejects.toThrow(
      "answered 400",
    );
    if (!PIVOT.pivot) throw new Error("No pivot");
    // Two values and a totals column: 511 keys and it make the 1,024 columns a pivot has at most.
    for (const [maxKeys, refused] of [
      [511, false],
      [512, true],
    ] as const) {
      const kept = { ...PIVOT, pivot: { ...PIVOT.pivot, maxKeys } };
      const asked = windowOutcome(
        await table.window(viewer, kept, { ...ACROSS, limit: maxKeys } as ViewWindow, null),
      );
      expect("error" in asked && asked.error.message).toEqual(
        refused && expect.stringMatching(/more than 1,024 columns/),
      );
    }
    world.server.clock.advance(86_401_000);
    expect(refusalOf(await table.window(viewer, PIVOT, window, token))).toMatchObject({
      code: "conflict",
      details: { reading: "expired" },
    });
  });
  it("takes a key a policy hides, named by hand, as one that is nowhere", async () => {
    if (!PIVOT.pivot) throw new Error("No pivot");
    const table = await target("question");
    const { regional, viewer } = world.clients;
    const across: TableView = {
      ...PIVOT,
      pivot: {
        ...PIVOT.pivot,
        by: [{ kind: "value", column: "status" }],
        across: { kind: "value", column: "customer_id" },
        maxKeys: 300,
      },
    };
    const listed = await table.window(
      viewer,
      across,
      { ...ACROSS, limit: 300 } as ViewWindow,
      null,
    );
    const own = answerOf(
      await table.window(regional, across, { ...ACROSS, limit: 300 } as ViewWindow, null),
    );
    const keys = labelsOf(own);
    const hidden = labelsOf(answerOf(listed)).find((key) => !keys.includes(key)) ?? null;
    expect(hidden).not.toBeNull();
    const nowhere = 987_654;
    const token = own.end.reading.token;
    const block = keys.slice(0, 64);
    const page = { after: null, skip: 0, limit: 10 };
    const more = keys.length > 64 ? {} : { last: true as const };
    // Among the keys across: refused alike, before anything is asked of the data source.
    const answers = async (key: number | string | boolean | null) => {
      const refused = [];
      for (const window of [
        { part: "pivot", keys: [...block.slice(1), key], ...more, ...page },
        { part: "pivot", keys: block.slice(1), past: key, ...more, ...page },
        { part: "cells", keys: [key], last: true, rows: ["Paid"] },
      ] as ViewWindow[])
        refused.push(refusalOf(await table.window(regional, across, window, token)));
      // As what the rows are ordered by, and among the rows themselves: the rows of no such key.
      const sorted: TableView = {
        ...across,
        pivot: {
          ...(across.pivot as NonNullable<TableView["pivot"]>),
          sort: [{ by: { kind: "cell", name: "amount", across: key }, direction: "desc" }],
        },
      };
      const ordered = answerOf(
        await table.window(
          regional,
          sorted,
          { part: "pivot", keys: block, ...more, ...page },
          token,
        ),
      );
      const mine = answerOf(await table.window(regional, PIVOT, ACROSS, null));
      const cells = answerOf(
        await table.window(
          regional,
          PIVOT,
          { part: "cells", keys: labelsOf(mine), last: true, rows: [key, keys[0] ?? null] },
          mine.end.reading.token,
        ),
      );
      return { refused, ordered: resultRows(ordered.result), cells: resultRows(cells.result) };
    };
    const [one, other] = [await answers(hidden), await answers(nowhere)];
    expect(one).toEqual(other);
    expect(one.refused.map(({ code }) => code)).toEqual(Array(3).fill("invalid-request"));
    expect(one.cells.map((row) => row[pivotColumns.key])).toEqual([keys[0]]);
  });

  it.each(ROUTES)(
    "%s: a person who lost access between two windows is refused the next",
    async (route) => {
      const table = await target(route);
      const regional = world.clients.regional;
      const first = answerOf(await table.window(regional, BY_CUSTOMER, rowsAfter(null, 10), null));
      expect(first.end.more).toBe(true);
      const headings = answerOf(await table.window(regional, PIVOT, ACROSS, null));
      const me = await regional.me();
      await changePerson(world.clients.admin, me.user.id, { groupIds: [] });
      try {
        const whole = outcome(await table.whole(regional));
        const lost = refusalOf(
          await table.window(regional, PIVOT, { part: "totals" }, headings.end.reading.token),
        );
        expect(["forbidden", "not-found"]).toContain(lost.code);
        const next = refusalOf(
          await table.window(
            regional,
            BY_CUSTOMER,
            rowsAfter(first.end.next, 10),
            first.end.reading.token,
          ),
        );
        expect("error" in whole && whole.error.code).toBe(next.code);
        expect(["forbidden", "not-found"]).toContain(next.code);
      } finally {
        await changePerson(world.clients.admin, me.user.id, {
          groupIds: [world.ids.regionalGroup],
        });
      }
    },
  );

  it.each(ROUTES)(
    "%s: a row policy that changed between two windows ends the reading",
    async (route) => {
      const table = await target(route);
      const regional = world.clients.regional;
      const first = answerOf(await table.window(regional, BY_CUSTOMER, rowsAfter(null, 10), null));
      const me = await regional.me();
      const attributes = me.user.attributes;
      const fewer = sample(
        "SELECT id FROM customers WHERE country = ? AND id <= 100 ORDER BY id",
        world.country,
      ).map((row) => Number(row.id));
      await changePerson(world.clients.admin, me.user.id, {
        attributes: { ...attributes, customer_ids: fewer },
      });
      try {
        const next = refusalOf(
          await table.window(
            regional,
            BY_CUSTOMER,
            rowsAfter(first.end.next, 10),
            first.end.reading.token,
          ),
        );
        expect(next).toMatchObject({ code: "conflict", details: { reading: "expired" } });
        // Read again, only orders the policy gives now.
        const read = await readAll(table, regional, BY_CUSTOMER, 10);
        if ("error" in read) throw new Error(JSON.stringify(read.error));
        for (const row of read.rows) expect(fewer).toContain(row.customer_id);
      } finally {
        await changePerson(world.clients.admin, me.user.id, { attributes });
      }
    },
  );

  it("a row policy that began between two windows ends the reading before its order is decided", async () => {
    // Orders whole, in no particular order: read on only where no row policy narrows them.
    const plain = world.ids.questions.plainOrders;
    const revision = await questionAt(plain);
    const lifted = world.clients.regionalLifted;
    const own: TableView = { version: 1, sort: [] };
    const window = async (after: string | null, reading: string | null) =>
      runEvents(lifted, runRoutes.questionWindow, {
        params: { id: plain },
        body: { revision, view: own, window: rowsAfter(after, 10), reading },
      });
    const first = answerOf(await window(null, null));
    expect(first.end.more).toBe(true);
    const me = await lifted.me();
    const { groups } = await world.clients.admin.ok(userRoutes.get, {
      params: { id: me.user.id },
    });
    const groupIds = groups.map((group) => group.id);
    // Out of Builders, whose grant lifted Regional's policy: the policy narrows the orders now.
    await changePerson(world.clients.admin, me.user.id, { groupIds: [world.ids.regionalGroup] });
    try {
      expect(refusalOf(await window(first.end.next, first.end.reading.token))).toMatchObject({
        code: "conflict",
        details: { reading: "expired" },
      });
      // Read again from the top, the order is what refuses it.
      expect(refusalOf(await window(null, null))).toMatchObject({
        code: "unsupported",
        details: { reading: "no-order" },
      });
    } finally {
      await changePerson(world.clients.admin, me.user.id, { groupIds });
    }
  });

  it("a hidden field: no window holds it where the whole run does not, and a view naming it is refused", async () => {
    const total = world.ids.fields["orders.total"] ?? "";
    await world.clients.admin.ok(metadataRoutes.updateField, {
      params: { id: total },
      body: {
        expected: await readField(world.clients.admin, world.ids.source, total),
        visibility: "hidden",
      },
    });
    try {
      const query: StructuredQuery = {
        ...world.table("orders"),
        stages: [{ filters: [call("<=", [col("customer_id"), lit(CUSTOMERS)])] }],
      };
      const ask = (view: TableView) =>
        runEvents(world.clients.builder, runRoutes.queryWindow, {
          body: { query, view, window: rowsAfter(null, 50), reading: null },
        });
      const whole = outcome(
        await runEvents(world.clients.builder, runRoutes.adHoc, { body: { query } }),
      );
      if (!("result" in whole)) throw new Error(JSON.stringify(whole));
      const names = whole.result.columns.map((column) => column.name);
      expect(names).not.toContain("total");
      expect(
        refusalOf(
          await runEvents(world.clients.builder, runRoutes.queryWindow, {
            body: { query, view: PIVOT, window: ACROSS, reading: null },
          }),
        ),
      ).toMatchObject({ code: "invalid-request" });
      const window = answerOf(await ask(BY_CUSTOMER));
      expect(window.result.columns.map((column) => column.name)).toEqual(names);
      for (const view of [
        { version: 1, sort: [{ column: "total", direction: "asc" }] },
        {
          version: 1,
          sort: [],
          groups: { by: [{ kind: "value", column: "total" }], aggregates: [], sort: [] },
        },
        {
          version: 1,
          sort: [],
          totals: [{ name: "t", of: { kind: "column", function: "sum", column: "total" } }],
        },
      ] as TableView[]) {
        expect(refusalOf(await ask(view))).toMatchObject({ code: "invalid-request" });
      }
    } finally {
      await world.clients.admin.ok(metadataRoutes.updateField, {
        params: { id: total },
        body: {
          expected: await readField(world.clients.admin, world.ids.source, total),
          visibility: "visible",
        },
      });
    }
  });
});

describe("a reading and its places", () => {
  /** A first window of the small question's table, read by `who`. */
  async function begun(who: Person = "viewer", view = BY_CUSTOMER) {
    const table = await target("question");
    const first = answerOf(await table.window(world.clients[who], view, rowsAfter(null, 10), null));
    if (first.end.next === null) throw new Error("No place.");
    return { table, token: first.end.reading.token, place: first.end.next, first };
  }

  it("goes on for its person, and for no one else", async () => {
    const { table, token, place } = await begun("viewer");
    answerOf(await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), token));
    const builder = refusalOf(
      await table.window(world.clients.builder, BY_CUSTOMER, rowsAfter(place, 10), token),
    );
    expect(builder).toMatchObject({ code: "conflict", details: { reading: "expired" } });
  });

  it("goes on for the question it read, at its revision, and nothing else", async () => {
    const { token, place } = await begun("viewer");
    const plain = refusalOf(
      await runEvents(world.clients.viewer, runRoutes.questionWindow, {
        params: { id: world.ids.questions.plainOrders },
        body: {
          revision: await questionAt(world.ids.questions.plainOrders),
          view: BY_CUSTOMER,
          window: rowsAfter(place, 10),
          reading: token,
        },
      }),
    );
    expect(plain).toMatchObject({ code: "conflict", details: { reading: "expired" } });
    const composed = refusalOf(
      await runEvents(world.clients.viewer, runRoutes.queryWindow, {
        body: {
          query: smallQuery(),
          view: BY_CUSTOMER,
          window: rowsAfter(place, 10),
          reading: token,
        },
      }),
    );
    // The viewer may not compose: refused before any token is looked at.
    expect(composed.code).toBe("forbidden");
    // The question saved again: the old revision is refused, and the new one does not take the old reading.
    const read = await world.clients.admin.ok(questionRoutes.get, { params: { id: small } });
    await world.clients.admin.ok(questionRoutes.update, {
      params: { id: small },
      body: { revision: read.revision, description: `Read at ${Date.now()}` },
    });
    const table = await target("question");
    expect(
      refusalOf(await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), token)),
    ).toMatchObject({ code: "conflict", details: { reading: "expired" } });
    const old = refusalOf(
      await runEvents(world.clients.viewer, runRoutes.questionWindow, {
        params: { id: small },
        body: {
          revision: read.revision,
          view: BY_CUSTOMER,
          window: rowsAfter(null, 10),
          reading: null,
        },
      }),
    );
    // Out of date, as a reading that ended: Refresh reads the question as it is now.
    expect(old).toMatchObject({
      code: "conflict",
      message:
        "This question changed since you opened it. Refresh the table to read it as it is now.",
      details: { reading: "expired" },
    });
  });

  it("goes on under the filters it read, and not under others", async () => {
    const completed = await target("card", { status: "Completed" });
    const first = answerOf(
      await completed.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 10), null),
    );
    const returned = await target("card", { status: "Returned" });
    const refused = refusalOf(
      await returned.window(
        world.clients.viewer,
        BY_CUSTOMER,
        rowsAfter(first.end.next, 10),
        first.end.reading.token,
      ),
    );
    expect(refused).toMatchObject({ code: "conflict", details: { reading: "expired" } });
  });

  it("gives places that open only in their own list and reading", async () => {
    const { table, token, place } = await begun("viewer");
    const refusedWith = {
      code: "invalid-request",
      message: expect.stringMatching(/cannot go on from there/),
    };
    // Another sort.
    const other: TableView = { version: 1, sort: [{ column: "customer_id", direction: "asc" }] };
    expect(
      refusalOf(await table.window(world.clients.viewer, other, rowsAfter(place, 10), token)),
    ).toMatchObject(refusedWith);
    // Another part: the place of a list of rows, given to a list of groups.
    const grouped: TableView = {
      ...BY_CUSTOMER,
      groups: { by: [{ kind: "value", column: "status" }], aggregates: [], sort: [] },
    };
    expect(
      refusalOf(
        await table.window(
          world.clients.viewer,
          grouped,
          { part: "groups", parent: [], after: place, skip: 0, limit: 2 },
          token,
        ),
      ),
    ).toMatchObject(refusedWith);
    // Another reading of the same list.
    const second = await begun("viewer");
    expect(
      refusalOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), second.token),
      ),
    ).toMatchObject(refusedWith);
    // A place with no reading, a token that is not one, and a place that is not one.
    expect(
      refusalOf(await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), null)),
    ).toMatchObject({ code: "conflict", details: { reading: "expired" } });
    expect(
      refusalOf(
        await table.window(
          world.clients.viewer,
          BY_CUSTOMER,
          rowsAfter(place, 10),
          "x".repeat(200),
        ),
      ),
    ).toMatchObject({ code: "conflict", details: { reading: "expired" } });
    expect(
      refusalOf(
        await table.window(
          world.clients.viewer,
          BY_CUSTOMER,
          rowsAfter(tampered(place), 10),
          token,
        ),
      ),
    ).toMatchObject(refusedWith);
  });

  it("gives a group's rows places that open only under the grouping they were read in", async () => {
    const table = await target("question");
    const groupedBy = (column: string): TableView => ({
      ...BY_CUSTOMER,
      groups: { by: [{ kind: "value", column }], aggregates: [], sort: [] },
    });
    // Customer 7's orders, two of them, then a place among them.
    const first = answerOf(
      await table.window(
        world.clients.viewer,
        groupedBy("customer_id"),
        rowsAfter(null, 2, 0, [7]),
        null,
      ),
    );
    expect(first.end.more).toBe(true);
    const token = first.end.reading.token;
    // The same path under another grouping is another list: the order with id 7.
    expect(
      refusalOf(
        await table.window(
          world.clients.viewer,
          groupedBy("id"),
          rowsAfter(first.end.next, 2, 0, [7]),
          token,
        ),
      ),
    ).toMatchObject({
      code: "invalid-request",
      message: expect.stringMatching(/cannot go on from there/),
    });
    answerOf(
      await table.window(
        world.clients.viewer,
        groupedBy("customer_id"),
        rowsAfter(first.end.next, 2, 0, [7]),
        token,
      ),
    );
  });

  /** What `read` comes to where `meanwhile` happens after it read its source, whose one place is taken. */
  async function asItWaits<T>(read: () => Promise<T>, meanwhile: () => Promise<unknown>) {
    const { gate } = world.server.services.pipeline;
    const { source } = world.ids;
    const release = await gate.enter(
      { source: { id: source, limit: 1 }, userId: "another", workClass: "question" },
      { signal: new AbortController().signal },
    );
    const waiting = read();
    try {
      await waitFor(() => gate.waiting(`source:${source}`) === 1);
      await meanwhile();
    } finally {
      release();
    }
    return await waiting;
  }

  it("gives no window kept past a lifetime shortened as the window was read", async () => {
    const { admin, viewer } = world.clients;
    const { source } = world.ids;
    await changeSource(admin, source, { cacheTtlSeconds: 600, statementLimit: 1 });
    try {
      const { table, token, place } = await begun("viewer");
      const next = async () =>
        answerOf(await table.window(viewer, BY_CUSTOMER, rowsAfter(place, 10), token)).result;
      await asItWaits(next, () => changeSource(admin, source, { cacheTtlSeconds: 60 }));
      world.server.clock.advance(61_000);
      expect((await next()).fromCache).toBe(false);
      expect((await next()).fromCache).toBe(true);
    } finally {
      await changeSource(admin, source, { cacheTtlSeconds: null, statementLimit: null });
    }
  });

  it("gives the next to ask what Refresh read, also where another source's lifetime changed meanwhile", async () => {
    const { admin, viewer } = world.clients;
    const { source } = world.ids;
    const other = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Other",
        engine: "sqlite",
        settings: { path: world.samplePath },
        access: "none",
      },
    });
    await changeSource(admin, source, { cacheTtlSeconds: 600, statementLimit: 1 });
    try {
      const { table, token, place } = await begun("viewer");
      const next = async (fresh = false) =>
        answerOf(await table.window(viewer, BY_CUSTOMER, rowsAfter(place, 10), token, { fresh }))
          .result;
      const { computedAt: before } = await next();
      world.server.clock.advance(1000);
      const { computedAt } = await asItWaits(
        () => next(true),
        () => changeSource(admin, other.id, { cacheTtlSeconds: 60 }),
      );
      expect(computedAt).not.toBe(before);
      expect(await next()).toMatchObject({ fromCache: true, computedAt });
    } finally {
      await changeSource(admin, source, { cacheTtlSeconds: null, statementLimit: null });
      await admin.ok(datasourceRoutes.delete, { params: { id: other.id } });
    }
  });

  it("ends when its source's metadata or settings change, or after a day, not with the cache lifetime", async () => {
    // Metadata: a field renamed.
    let { table, token, place } = await begun("viewer");
    const status = world.ids.fields["orders.status"] ?? "";
    await world.clients.admin.ok(metadataRoutes.updateField, {
      params: { id: status },
      body: {
        expected: await readField(world.clients.admin, world.ids.source, status),
        displayName: "State",
      },
    });
    try {
      expect(
        refusalOf(
          await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), token),
        ),
      ).toMatchObject({
        code: "conflict",
        message:
          "The data this table reads changed since it was read. Refresh the table to read it again.",
        details: { reading: "expired" },
      });
    } finally {
      await world.clients.admin.ok(metadataRoutes.updateField, {
        params: { id: status },
        body: {
          expected: await readField(world.clients.admin, world.ids.source, status),
          displayName: "Status",
        },
      });
    }
    // Settings: the source moved to a copy of its file.
    ({ table, token, place } = await begun("viewer"));
    const copy = join(dirname(world.samplePath), "windows-copy.sqlite");
    copyFileSync(world.samplePath, copy);
    const source = await world.clients.admin.ok(datasourceRoutes.get, {
      params: { id: world.ids.source },
    });
    await changeSource(world.clients.admin, world.ids.source, {
      settings: { path: copy },
      settingsVersion: source.settingsVersion,
    });
    expect(
      refusalOf(await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), token)),
    ).toMatchObject({ code: "conflict", details: { reading: "expired" } });
    // A day, so that its relative periods are not held in the past for good. Not the source's cache
    // lifetime: that ends what is kept of its windows and totals, which are asked of the source again.
    await changeSource(world.clients.admin, world.ids.source, { cacheTtlSeconds: 60 });
    try {
      ({ table, token, place } = await begun("viewer"));
      const view: TableView = { ...BY_CUSTOMER, totals: [{ name: "n", of: { kind: "rows" } }] };
      const next = () => table.window(world.clients.viewer, view, rowsAfter(place, 10), token);
      const totals = () => table.window(world.clients.viewer, view, { part: "totals" }, token);
      const opened = world.server.clock.now().toISOString();
      for (const read of [next, totals]) answerOf(await read());
      world.server.clock.advance(30_000);
      for (const read of [next, totals]) {
        const kept = { fromCache: true, computedAt: opened };
        expect(answerOf(await read()).result).toMatchObject(kept);
      }
      world.server.clock.advance(31_000);
      for (const read of [next, totals]) {
        const asked = { fromCache: false, computedAt: world.server.clock.now().toISOString() };
        expect(answerOf(await read()).result).toMatchObject(asked);
      }
      world.server.clock.advance(23 * 60 * 60 * 1000);
      answerOf(await next());
      world.server.clock.advance(60 * 60 * 1000);
      expect(refusalOf(await next())).toMatchObject({
        code: "conflict",
        details: { reading: "expired" },
      });
    } finally {
      await changeSource(world.clients.admin, world.ids.source, { cacheTtlSeconds: null });
    }
    // A clock moved back: a reading begun a moment ahead, as on another server, stands; one begun
    // further ahead would otherwise never age.
    ({ table, token, place } = await begun("viewer"));
    world.server.clock.advance(-59_000);
    answerOf(await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), token));
    world.server.clock.advance(-2_000);
    expect(
      refusalOf(await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(place, 10), token)),
    ).toMatchObject({ code: "conflict", details: { reading: "expired" } });
    world.server.clock.advance(61_000);
  });
});

describe("what one window may cost", () => {
  it("skips at most the server's bound past its place, which its reading says: one under, at, and one over", async () => {
    const limits = world.server.services.pipeline.limits;
    const before = limits.maxSkipRows;
    limits.maxSkipRows = 100;
    try {
      const table = await target("question");
      const ids = sample(
        "SELECT id FROM orders WHERE customer_id <= ? ORDER BY customer_id DESC, id",
        CUSTOMERS,
      ).map((row) => row.id);
      for (const skip of [99, 100]) {
        const answer = answerOf(
          await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 5, skip), null),
        );
        expect(resultRows(answer.result).map((row) => row.id)).toEqual(ids.slice(skip, skip + 5));
        // The table stands for no more rows than a jump reaches.
        expect(answer.end.reading.maxSkip).toBe(100);
      }
      expect(
        refusalOf(
          await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 5, 101), null),
        ),
      ).toEqual({
        code: "invalid-request",
        message:
          "These rows are more than 100 rows past the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.",
        details: { reading: "too-far" },
      });
      // From a place, the rows it skips include those tied with it that were read already.
      const first = answerOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 5), null),
      );
      const jumped = answerOf(
        await table.window(
          world.clients.viewer,
          BY_CUSTOMER,
          rowsAfter(first.end.next, 5, 90),
          first.end.reading.token,
        ),
      );
      expect(resultRows(jumped.result).map((row) => row.id)).toEqual(ids.slice(95, 100));
    } finally {
      limits.maxSkipRows = before;
    }
  });

  /** A table composed in the editor, read in windows of `limit` as a person scrolls. */
  const composed = (query: StructuredQuery): Target => ({
    whole: (client) => runEvents(client, runRoutes.adHoc, { body: { query } }),
    window: (client, view, window, reading) =>
      runEvents(client, runRoutes.queryWindow, { body: { query, view, window, reading } }),
  });

  it("reads on past a time more rows share than a window may skip, every row once", async () => {
    const limits = world.server.services.pipeline.limits;
    const before = limits.maxSkipRows;
    limits.maxSkipRows = 10;
    // About twenty orders to a month: a place at a month goes on to the key after it.
    const customers = 80;
    try {
      const table = composed({
        ...world.table("orders"),
        stages: [
          {
            custom: [
              {
                name: "month",
                expr: call("time-bucket", [col("created_at")], { unit: "month" }),
              },
            ],
            fields: [col("id"), { type: "custom", name: "month" }],
            filters: [call("<=", [col("customer_id"), lit(customers)])],
          },
        ],
      });
      const view: TableView = { version: 1, sort: [{ column: "month", direction: "desc" }] };
      const read = await readAll(table, world.clients.admin, view, 7);
      if ("error" in read) throw new Error(JSON.stringify(read.error));
      expect(read.columns).toEqual(["id", "month"]);
      expect(read.answers.every((answer) => answer.end.stop === undefined)).toBe(true);
      expect(read.rows.map((row) => row.id)).toEqual(
        sample(
          "SELECT id FROM orders WHERE customer_id <= ? ORDER BY strftime('%Y-%m', created_at) DESC, id",
          customers,
        ).map((row) => row.id),
      );
    } finally {
      limits.maxSkipRows = before;
    }
  });

  it("stops in words of its own where more rows than it may skip are alike in every column", async () => {
    const limits = world.server.services.pipeline.limits;
    const before = limits.maxSkipRows;
    limits.maxSkipRows = 20;
    try {
      // Statuses alone: hundreds of rows alike in the one column, and no key to tell them apart.
      const table = composed({
        ...world.table("orders"),
        stages: [
          {
            fields: [col("status")],
            filters: [call("<=", [col("customer_id"), lit(CUSTOMERS)])],
          },
        ],
      });
      const view: TableView = { version: 1, sort: [{ column: "status", direction: "asc" }] };
      let reading: string | null = null;
      let after: string | null = null;
      const rows: Row[] = [];
      let last: Answer | undefined;
      for (let round = 0; round < 20; round++) {
        last = answerOf(
          await table.window(world.clients.admin, view, rowsAfter(after, 7), reading),
        );
        rows.push(...resultRows(last.result));
        if (last.end.next === null) break;
        reading = last.end.reading.token;
        after = last.end.next;
      }
      expect(last?.end).toMatchObject({
        more: true,
        next: null,
        stop: "This table cannot read on past these rows: the rows after them are alike in everything it is sorted by, so nothing tells them apart. Add a column that tells them apart, or summarize the table.",
      });
      // Read as far as the bound allows, each row the one the database lists there.
      expect(rows).toEqual(
        sample(
          "SELECT status FROM orders WHERE customer_id <= ? ORDER BY status LIMIT ?",
          CUSTOMERS,
          rows.length,
        ),
      );
      expect(rows.length).toBeGreaterThan(20);
    } finally {
      limits.maxSkipRows = before;
    }
  });

  it("holds at most the server's rows and bytes, and says more follow", async () => {
    const limits = world.server.services.pipeline.limits;
    const before = { maxRows: limits.maxRows, maxResultBytes: limits.maxResultBytes };
    const table = await target("question");
    try {
      limits.maxRows = 50;
      const capped = answerOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 10_000), null),
      );
      expect(capped.result.rowCount).toBe(50);
      expect(capped.end.more).toBe(true);
      limits.maxRows = before.maxRows;
      limits.maxResultBytes = 6_000;
      const read = await readAll(table, world.clients.viewer, BY_CUSTOMER, 10_000);
      if ("error" in read) throw new Error(JSON.stringify(read.error));
      expect(read.answers.length).toBeGreaterThan(3);
      expect(read.rows.map((row) => row.id)).toEqual(
        sample(
          "SELECT id FROM orders WHERE customer_id <= ? ORDER BY customer_id DESC, id",
          CUSTOMERS,
        ).map((row) => row.id),
      );
    } finally {
      Object.assign(limits, before);
    }
  });
});

describe("rows the database finds alike that are not the same", () => {
  // Text that ignores case and trailing blanks, with no key: the database ties rows Novi must
  // not count as one, or a reading repeats them without end.
  const ROWS: [number, string][] = [
    [1, "A"],
    [1, "a"],
    [1, "A"],
    [1, "a"],
    [1, "a "],
    [2, "b"],
    [2, "B"],
    [3, "c"],
  ];
  let source: string;
  beforeAll(async () => {
    const path = join(dirname(world.samplePath), "windows-alike.sqlite");
    const db = new DatabaseSync(path);
    db.exec(
      "CREATE TABLE folded (n INTEGER NOT NULL, name TEXT COLLATE NOCASE NOT NULL); CREATE TABLE trimmed (n INTEGER NOT NULL, name TEXT COLLATE RTRIM NOT NULL)",
    );
    for (const table of ["folded", "trimmed"]) {
      const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?)`);
      for (const [n, name] of ROWS) insert.run(n, name);
    }
    db.close();
    const created = await world.clients.admin.ok(datasourceRoutes.create, {
      body: {
        name: "Alike",
        engine: "sqlite",
        settings: { path },
        access: "none",
        cacheTtlSeconds: null,
      },
    });
    source = created.id;
    await world.server.services.jobs.runDue();
  });

  /** Rows in an order of their own, to compare as the rows held. */
  const held = (rows: Row[]) => rows.map((row) => JSON.stringify(row)).sort();

  it("reads every row once, in windows of 1, 2, and 3, sorted by each column both ways, as built and in SQL", async () => {
    const admin = world.clients.admin;
    const expected = held(ROWS.map(([n, name]) => ({ n, name })));
    for (const table of ["folded", "trimmed"]) {
      const built: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: source,
        source: { type: "table", schema: null, table },
        stages: [{}],
      };
      const written = { ...world.native(`SELECT n, name FROM ${table}`), datasourceId: source };
      // Cut by the row limit, as the editor's answer is where its table reads on.
      const ran = outcome(
        await withMaxRows(3, () => runEvents(admin, runRoutes.adHoc, { body: { query: written } })),
      );
      if (!("result" in ran)) throw new Error(JSON.stringify(ran));
      const columns = ran.result.sealedColumns;
      for (const [query, more] of [
        [built, {}],
        [written, { columns }],
      ] as const) {
        for (const column of ["n", "name"])
          for (const direction of ["asc", "desc"] as const)
            for (const limit of [1, 2, 3]) {
              const view: TableView = { version: 1, sort: [{ column, direction }] };
              const read = await readAll(
                {
                  whole: (client) => runEvents(client, runRoutes.adHoc, { body: { query } }),
                  window: (client, view, window, reading) =>
                    runEvents(client, runRoutes.queryWindow, {
                      body: { query, view, window, reading, ...more },
                    }),
                },
                admin,
                view,
                limit,
              );
              const label = { table, sql: query.type, column, direction, limit };
              if ("error" in read) throw new Error(JSON.stringify({ label, ...read }));
              expect({ label, rows: held(read.rows) }).toEqual({ label, rows: expected });
            }
      }
    }
  });
});

describe("one person scrolling", () => {
  /** Seconds of work for SQLite, counting to `steps`, returning one row: `n` past the count. */
  const SECONDS = (n: number, steps = 8_000_000) =>
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${steps}) SELECT count(*) + ${n} AS n FROM c`;
  const integer = (name: string): QueryColumn => ({
    name,
    displayName: name,
    baseType: "integer",
    kind: "raw",
    role: "dimension",
  });

  /**
   * The columns of `query`, one whole number `n`, sealed for the analyst as
   * a run of it the limit cut seals them: these statements answer one row.
   */
  async function sealedFor(query: Query): Promise<string> {
    const me = await world.clients.analyst.me();
    const sealed = sealColumns(
      world.server.services.secrets,
      readerOf(me.user.id),
      writtenStatement(world.ids.source, query, {}),
      [integer("n")],
    );
    if (sealed === null) throw new Error("The columns were not sealed.");
    return sealed;
  }

  it("has a window's statement stopped at its source when its request goes", async () => {
    const pipeline = world.server.services.pipeline;
    const source = `source:${world.ids.source}`;
    await waitFor(() => pipeline.gate.running(source) === 0);
    const sent = pipeline.stops.sent;
    const query = world.native(SECONDS(0, 40_000_000));
    const response = await rawRequest(world.server, world.clients.analyst, runRoutes.queryWindow, {
      body: {
        query,
        columns: await sealedFor(query),
        view: { version: 1, sort: [{ column: "n", direction: "asc" }] },
        window: rowsAfter(null, 100),
        reading: null,
      },
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const chunk = await reader.read();
    const started = runEventSchema.parse(
      JSON.parse(new TextDecoder().decode(chunk.value).split("\n")[0] ?? ""),
    );
    if (started.type !== "started") throw new Error("The window did not start.");
    await waitFor(() => pipeline.executions.size === 1);
    await reader.cancel();
    await waitFor(() => pipeline.executions.size === 0);
    // The source keeps its place until the process doing the sort has exited.
    expect(pipeline.stops.sent).toBe(sent + 1);
    await waitFor(() => pipeline.gate.running(source) === 0);
    const [recorded] = await world.server.services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.id, started.runId));
    expect(recorded).toMatchObject({ errorCode: "query-cancelled" });
    expect(recorded?.readingId).not.toBeNull();
  });

  it("reads nothing of the application database before the person's turn, on each route", async () => {
    const limits = world.server.services.pipeline.limits;
    const before = { perUser: limits.perUser, userTurnQueueLength: limits.userTurnQueueLength };
    const card = await cardAt();
    // Revisions nobody read: refused for them only once the question or dashboard is read.
    const asks = {
      question: () =>
        runEvents(world.clients.viewer, runRoutes.questionWindow, {
          params: { id: small },
          body: { revision: 999, view: BY_CUSTOMER, window: rowsAfter(null, 10), reading: null },
        }),
      card: () =>
        runEvents(world.clients.viewer, runRoutes.cardWindow, {
          params: { id: board.id, cardId: board.cardId },
          body: {
            revision: card.revision,
            questionRevision: 999,
            view: BY_CUSTOMER,
            window: rowsAfter(null, 10),
            reading: null,
          },
        }),
    };
    for (const [route, ask] of Object.entries(asks)) {
      expect({ route, refusal: refusalOf(await ask()).code }).toEqual({
        route,
        refusal: "conflict",
      });
    }
    // No turn for the person, and no line to wait in: the turn is what refuses them.
    Object.assign(limits, { perUser: 0, userTurnQueueLength: 0 });
    try {
      for (const [route, ask] of Object.entries(asks)) {
        expect({ route, refusal: refusalOf(await ask()).code }).toEqual({
          route,
          refusal: "rate-limited",
        });
      }
    } finally {
      Object.assign(limits, before);
    }
  });

  it("more windows asked at once by one person than may wait leave another person served", async () => {
    const pipeline = world.server.services.pipeline;
    const limits = pipeline.limits;
    const before = { perUser: limits.perUser, userQueueLength: limits.userQueueLength };
    Object.assign(limits, { perUser: 1, userQueueLength: 3 });
    try {
      let settled = 0;
      const queries = Array.from({ length: 6 }, (_, n) => world.native(SECONDS(n)));
      const sealed = await Promise.all(queries.map(sealedFor));
      const flood = queries.map((query, n) =>
        runEvents(world.clients.analyst, runRoutes.queryWindow, {
          body: {
            query,
            columns: sealed[n],
            view: { version: 1, sort: [{ column: "n", direction: "asc" }] },
            window: rowsAfter(null, 10),
            reading: null,
          },
        }).finally(() => {
          settled++;
        }),
      );
      await waitFor(() => pipeline.executions.size >= 1);
      const table = await target("question");
      const served = answerOf(
        await table.window(world.clients.viewer, BY_CUSTOMER, rowsAfter(null, 50), null),
      );
      expect(served.result.rowCount).toBe(50);
      // The viewer was answered while the analyst's windows still waited or ran.
      expect(settled).toBeLessThan(6);
      const outcomes = (await Promise.all(flood)).map((events) => {
        const answered = windowOutcome(events);
        return "error" in answered ? answered.error.code : "answered";
      });
      expect(outcomes.filter((each) => each === "answered").length).toBeGreaterThanOrEqual(1);
      expect(new Set(outcomes)).toEqual(new Set(["answered", "rate-limited"]));
    } finally {
      Object.assign(limits, before);
    }
  });
});

describe("a question in SQL whose columns changed since its run", () => {
  let path: string;
  let source: string;
  beforeAll(async () => {
    path = join(dirname(world.samplePath), "windows-changed.sqlite");
    const db = new DatabaseSync(path);
    db.exec(
      "CREATE TABLE facts (id INTEGER PRIMARY KEY, status TEXT NOT NULL, total REAL NOT NULL); CREATE VIEW shown AS SELECT id, status, total FROM facts",
    );
    const insert = db.prepare("INSERT INTO facts VALUES (?, ?, ?)");
    for (let id = 1; id <= 30; id++) insert.run(id, `s${id % 4}`, id * 1.5);
    db.close();
    const created = await world.clients.admin.ok(datasourceRoutes.create, {
      body: {
        name: "Changed",
        engine: "sqlite",
        settings: { path },
        access: "none",
        cacheTtlSeconds: null,
      },
    });
    source = created.id;
    await world.server.services.jobs.runDue();
  });

  /** Replaces the view the SQL reads, as someone with the database may between two windows. */
  const replace = (select: string) => {
    const db = new DatabaseSync(path);
    db.exec(`DROP VIEW shown; CREATE VIEW shown AS ${select}`);
    db.close();
  };
  const OUT_OF_DATE = {
    code: "conflict",
    message: expect.stringMatching(/changed since it was read/),
    details: { reading: "expired" },
  };

  it("keeps sealed headers across moves and additions, and expires windows and downloads for missing names", async () => {
    const admin = world.clients.admin;
    const query = { ...world.native("SELECT * FROM shown"), datasourceId: source };
    const ran = outcome(
      await withMaxRows(5, () => runEvents(admin, runRoutes.adHoc, { body: { query } })),
    );
    if (!("result" in ran)) throw new Error(JSON.stringify(ran));
    const columns = ran.result.sealedColumns;
    const view: TableView = { version: 1, sort: [{ column: "status", direction: "asc" }] };
    const sort = [{ column: "status", direction: "asc" as const }];
    const window = (after: string | null, reading: string | null) =>
      runEvents(admin, runRoutes.queryWindow, {
        body: { query, columns, view, window: rowsAfter(after, 5), reading },
      });
    const download = () =>
      rawRequest(world.server, admin, runRoutes.downloadAdHoc, {
        body: { query, columns, format: "jsonl", sort },
      });
    const first = answerOf(await window(null, null));
    expect(first.result.rowCount).toBe(5);
    const next = first.end.next;
    const token = first.end.reading.token;
    try {
      replace("SELECT total, status, id FROM facts");
      const moved = resultRows(answerOf(await window(next, token)).result);
      expect(moved).toHaveLength(5);
      for (const row of moved) {
        expect(row.status).toBe(`s${Number(row.id) % 4}`);
        expect(row.total).toBe(Number(row.id) * 1.5);
      }
      replace("SELECT id, total AS again, status, total FROM facts");
      expect(resultRows(answerOf(await window(next, token)).result)).toEqual(moved);
      const added = await download();
      expect(added.status).toBe(200);
      const firstRow = JSON.parse((await added.text()).split("\n")[0] ?? "{}");
      expect(Object.keys(firstRow)).toEqual(["id", "status", "total"]);

      for (const [change, select] of [
        ["a column gone", "SELECT id, total FROM facts"],
        ["a column renamed", "SELECT id, status AS state, total FROM facts"],
      ] as const) {
        replace(select);
        expect({ change, next: refusalOf(await window(next, token)) }).toMatchObject({
          change,
          next: OUT_OF_DATE,
        });
        expect({ change, begun: refusalOf(await window(null, null)) }).toMatchObject({
          change,
          begun: OUT_OF_DATE,
        });
        const file = await download();
        expect({ change, status: file.status, body: await file.json() }).toMatchObject({
          change,
          status: 409,
          body: { error: OUT_OF_DATE },
        });
      }
    } finally {
      replace("SELECT id, status, total FROM facts");
    }
    // As it was, the reading goes on from where it was.
    const after = answerOf(await window(next, token));
    expect(after.result.rowCount).toBe(5);
  });

  it("reads on where its columns share a name, and is told by their places and types", async () => {
    const admin = world.clients.admin;
    const query = {
      ...world.native("SELECT id, status, status, total FROM shown"),
      datasourceId: source,
    };
    const ran = outcome(
      await withMaxRows(5, () => runEvents(admin, runRoutes.adHoc, { body: { query } })),
    );
    if (!("result" in ran)) throw new Error(JSON.stringify(ran));
    expect(ran.result.columns.map((column) => column.reportedName)).toEqual([
      "id",
      "status",
      "status",
      "total",
    ]);
    const keys = ran.result.columns.map((column) => column.name);
    expect(new Set(keys).size).toBe(4);
    expect(keys).not.toContain("status");
    expect(keys).not.toContain("status_2");
    const columns = ran.result.sealedColumns;
    const view: TableView = { version: 1, sort: [{ column: "id", direction: "desc" }] };
    const window: Target["window"] = (client, view, window, reading) =>
      runEvents(client, runRoutes.queryWindow, {
        body: { query, columns, view, window, reading },
      });
    const read = await readAll({ whole: async () => [], window }, admin, view, 7);
    if ("error" in read) throw new Error(JSON.stringify(read.error));
    expect(read.rows.map((row) => row.id)).toEqual(Array.from({ length: 30 }, (_, n) => 30 - n));
    const first = keys[1] ?? "";
    const second = keys[2] ?? "";
    for (const row of read.rows) {
      expect(row[first]).toBeDefined();
      expect(row[second]).toEqual(row[first]);
    }
    replace("SELECT id, total AS status, status AS total FROM facts");
    try {
      expect(refusalOf(await window(admin, view, rowsAfter(null, 5), null))).toMatchObject(
        OUT_OF_DATE,
      );
    } finally {
      replace("SELECT id, status, total FROM facts");
    }
  });
});
