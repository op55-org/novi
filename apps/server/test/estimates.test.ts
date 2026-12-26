import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  dashboardRoutes,
  lit,
  metadataRoutes,
  newId,
  type ParameterValues,
  questionRoutes,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  type TableView,
  type ViewWindow,
  visitorRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { tables } from "../src/db/schema.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import {
  buildSampleWorld,
  type Person,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";
import { tableIdOf } from "./support/tables.ts";

/**
 * Who is told about how many rows an answer has ("Large tables" in the
 * architecture): the table's stored row estimate, told only where the
 * answer is that table whole (no filter of the question's, a dashboard's,
 * or a drill's, no join, summary, limit, or later step) and the person sees
 * every row of it. Told alike, by one rule, in a reading's windows, in the
 * answer the row limit cut ("some rows of"), and in the table's metadata.
 * Never told a visitor of a public link, whoever published it.
 */

let world: SampleWorld;
let estimate = 0;
let ordersId = "";
const ids = { whole: "", filtered: "", limited: "", summarized: "", dashboard: "", card: "" };

const orders = (stage: StructuredQuery["stages"][number] = {}): StructuredQuery => ({
  ...world.table("orders"),
  stages: [stage],
});

/** By key, or a summary by its grouping: a view that reads on. */
const VIEW: TableView = { version: 1, sort: [{ column: "id", direction: "asc" }] };
const BY_STATUS: TableView = { version: 1, sort: [{ column: "status", direction: "asc" }] };
const FIRST: ViewWindow = { part: "rows", parent: [], after: null, skip: 0, limit: 10 };

beforeAll(async () => {
  world = await buildSampleWorld();
  // The engine's statistics, as a sync reads them into each table's row estimate.
  const writer = new DatabaseSync(world.samplePath);
  try {
    writer.exec("ANALYZE");
  } finally {
    writer.close();
  }
  await queueSync(world.server.services, world.server.services.db, world.ids.source);
  await world.server.services.jobs.runDue();
  const [row] = await world.server.services.db
    .select({ rowEstimate: tables.rowEstimate })
    .from(tables)
    .where(and(eq(tables.datasourceId, world.ids.source), eq(tables.name, "orders")));
  estimate = row?.rowEstimate ?? 0;
  ordersId = await tableIdOf(world.clients.admin, world.ids.source, "orders");

  const { admin } = world.clients;
  const save = async (name: string, query: StructuredQuery) =>
    (
      await admin.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query },
      })
    ).id;
  ids.whole = await save("Every order", orders());
  ids.filtered = await save("Returned orders", orders({ filters: [returned()] }));
  ids.limited = await save("Some orders", orders({ limit: 3000 }));
  ids.summarized = await save(
    "Orders by status",
    orders({
      aggregations: [{ name: "orders", expr: call("count", []) }],
      breakouts: [{ name: "status", expr: col("status") }],
    }),
  );
  const dashboard = await admin.ok(dashboardRoutes.create, {
    body: { name: "Orders", collectionId: world.ids.shared },
  });
  ids.dashboard = dashboard.id;
  ids.card = newId();
  await admin.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      revision: dashboard.revision,
      name: "Orders",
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
          id: ids.card,
          tabId: null,
          kind: "question",
          questionId: ids.whole,
          x: 0,
          y: 0,
          w: 4,
          h: 4,
          wiring: [
            { parameterId: "status", target: { type: "column", stage: 0, column: col("status") } },
          ] as never,
        },
      ],
    },
  });
}, 120_000);
afterAll(() => world?.stop());

/** A filter as the question's own, a dashboard's, or a drill's alike: one value of a column. */
const returned = () => call("=", [col("status"), lit("Returned")]);

/** What a reading is of, on its route. */
type Shape =
  | "whole question"
  | "whole table"
  | "filtered question"
  | "limited question"
  | "summarized question"
  | "card"
  | "card under a filter"
  | "drill";

/** A reading's first window on its route: its estimate, or the code it was refused with. */
async function windowOf(client: TestClient, shape: Shape): Promise<number | null | string> {
  const question = async (id: string) => {
    const { revision } = await world.clients.admin.ok(questionRoutes.get, { params: { id } });
    return runEvents(client, runRoutes.questionWindow, {
      params: { id },
      body: { revision, view: VIEW, window: FIRST, reading: null },
    });
  };
  const card = async (parameters: ParameterValues) => {
    const read = await world.clients.admin.ok(dashboardRoutes.get, {
      params: { id: ids.dashboard },
    });
    const { revision } = await world.clients.admin.ok(questionRoutes.get, {
      params: { id: ids.whole },
    });
    return runEvents(client, runRoutes.cardWindow, {
      params: { id: ids.dashboard, cardId: ids.card },
      body: {
        revision: read.revision,
        questionRevision: revision,
        parameters,
        view: VIEW,
        window: FIRST,
        reading: null,
      },
    });
  };
  const query = (asked: StructuredQuery, view = VIEW) =>
    runEvents(client, runRoutes.queryWindow, {
      body: { query: asked, view, window: FIRST, reading: null },
    });
  const events: RunEvent[] = await (() => {
    switch (shape) {
      case "whole question":
        return question(ids.whole);
      case "whole table":
        return query(orders());
      case "filtered question":
        return question(ids.filtered);
      case "limited question":
        return question(ids.limited);
      case "summarized question":
        return query(
          orders({
            aggregations: [{ name: "orders", expr: call("count", []) }],
            breakouts: [{ name: "status", expr: col("status") }],
          }),
          BY_STATUS,
        );
      case "card":
        return card({});
      case "card under a filter":
        return card({ status: "Returned" });
      case "drill":
        return query(orders({ filters: [returned()] }));
    }
  })();
  const error = events.find((event) => event.type === "error");
  if (error?.type === "error") return error.error.code;
  const end = events.find((event) => event.type === "window");
  if (end?.type !== "window") throw new Error(`No window: ${JSON.stringify(events)}`);
  return end.reading.estimate;
}

const SHAPES: Shape[] = [
  "whole question",
  "whole table",
  "filtered question",
  "limited question",
  "summarized question",
  "card",
  "card under a filter",
  "drill",
];

/** `E`: the table's estimate. Anything else is no estimate (null) or the refusal's code. */
const E = "estimate";
type Told = typeof E | null | string;

/**
 * Who is told the estimate of a reading, by what it reads. Only a table
 * whole, to someone who sees all its rows; a refusal where the person may
 * not run it at all, which a run of the same refuses too.
 */
const TABLE: Partial<Record<Person, Record<Shape, Told>>> = {
  admin: row(E, E),
  analyst: row(E, E),
  builder: row(E, E),
  ordersOnly: row(E, E),
  // Builders' grant, which has no row policy, lifts Regional's: every row, so told.
  regionalLifted: row(E, E),
  // May run saved questions on the source, not compose their own.
  viewer: row(E, "forbidden"),
  // Under a row policy: the answer, and no estimate.
  regional: row(null, null),
  regionalUnion: row(null, null),
  // May see the questions, not the data; and a data source they may not see is none to them.
  contentOnly: refused("forbidden", "not-found"),
  // Neither: no such question either.
  nobody: refused("not-found", "not-found"),
};

/** The told estimate of a table whole, `saved` on saved questions and cards, `composed` on queries composed. */
function row(saved: Told, composed: Told): Record<Shape, Told> {
  const none = (told: Told) => (told === E ? null : told);
  return {
    "whole question": saved,
    "whole table": composed,
    "filtered question": none(saved),
    // A limit keeps some of the table's rows: its table does not read on (`limited`).
    "limited question": saved === E || saved === null ? "unsupported" : saved,
    "summarized question": none(composed),
    card: saved,
    "card under a filter": none(saved),
    drill: none(composed),
  };
}

/** Refused with `saved` on saved questions and cards, `composed` on queries composed. */
function refused(saved: string, composed: string): Record<Shape, Told> {
  return {
    "whole question": saved,
    "whole table": composed,
    "filtered question": saved,
    "limited question": saved,
    "summarized question": composed,
    card: saved,
    "card under a filter": saved,
    drill: composed,
  };
}

describe("a reading's estimate", () => {
  it("is the table's row estimate from its statistics", () => {
    expect(estimate).toBeGreaterThan(2000);
  });

  for (const [person, expected] of Object.entries(TABLE) as [Person, Record<Shape, Told>][]) {
    it(`for ${person}`, async () => {
      const client = world.clients[person];
      const got: Record<string, unknown> = {};
      for (const shape of SHAPES) {
        const told = await windowOf(client, shape);
        got[shape] = told === estimate ? E : told;
      }
      expect(got).toEqual(expected);
    });
  }
});

describe("the same rule", () => {
  it("tells an answer in no particular order what its rows are some of, and the table's metadata how many", async () => {
    for (const [person, expected] of [
      ["admin", estimate],
      ["viewer", estimate],
      ["regional", null],
      ["regionalLifted", estimate],
    ] as const) {
      const client = world.clients[person];
      const someRowsOf = async (id: string) => {
        const events = await runEvents(client, runRoutes.question, { params: { id }, body: {} });
        const result = events.find((event) => event.type === "result");
        if (result?.type !== "result") throw new Error(JSON.stringify(events));
        return result.result.someRows;
      };
      expect([person, await someRowsOf(ids.whole)]).toEqual([person, { of: expected }]);
      // Some of a limit's rows, and of the filter's: neither is the table's count.
      expect([person, await someRowsOf(ids.limited)]).toEqual([person, { of: null }]);
      expect([person, await someRowsOf(ids.filtered)]).toEqual([person, { of: null }]);
      const table = await client.ok(metadataRoutes.table, { params: { id: ordersId } });
      expect([person, table.rowEstimate]).toEqual([person, expected]);
    }
  });

  it("tells no visitor of a public page how many rows a published table has", async () => {
    const { admin } = world.clients;
    await sharing(admin);
    const visitor = world.server.client();
    for (const target of [
      { kind: "question" as const, id: ids.whole },
      { kind: "dashboard" as const, id: ids.dashboard },
    ]) {
      const link = await makeLink(admin, target);
      const page = await visitor.ok(visitorRoutes.page, {}, link.options);
      const card = page.cards[0];
      if (!card) throw new Error("Nothing is published.");
      const shown = await answer(visitor, link, page.publicationId, card.id);
      if (typeof shown === "string") throw new Error(shown);
      // Every row the administrator who published it sees, and only that they are some of more.
      expect(shown).toMatchObject({ rowCount: 2000, truncated: true, someRows: { of: null } });
      const { data: _rows, ...said } = shown;
      expect(JSON.stringify([page, said])).not.toContain(String(estimate));
    }
  });
});
