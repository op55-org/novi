import {
  call,
  col,
  dashboardRoutes,
  newId,
  questionRoutes,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  type TableView,
  type ViewWindow,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEVERAL_SOURCES } from "../src/pipeline/readings.ts";
import {
  buildCombinedWorld,
  type CombinedPerson,
  type CombinedWorld,
} from "./support/combined-world.ts";
import { rawRequest, runEvents, runResult } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * A question over several data sources does not read on: its answer is
 * combined in the server's memory under a cap, and every window would read
 * every input again. Its result says why, and a window asked of it is
 * refused in the same words, on each route a table reads on by, to whoever
 * may run it; whoever may not is refused as running it refuses them.
 */

let world: CombinedWorld;
const ids = { combined: "", dashboard: "", card: "", revision: 0, dashboardRevision: 0 };

/** Shop's orders with their accounts in Ledger: two data sources. */
const combined = (): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        {
          alias: "a",
          strategy: "left",
          source: world.joined("ledger", "accounts"),
          on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
        },
      ],
    },
  ],
});

const REASON = { code: "unsupported", message: SEVERAL_SOURCES, reading: "several-sources" };

const VIEW: TableView = { version: 1, sort: [] };
const FIRST: ViewWindow = { part: "rows", parent: [], after: null, skip: 0, limit: 50 };

beforeAll(async () => {
  // Two rows a run: the orders are more, so every answer here is cut.
  world = await buildCombinedWorld({ runLimits: { defaultRows: 2 } });
  const { admin } = world.clients;
  const question = await admin.ok(questionRoutes.create, {
    body: { name: "Orders with accounts", collectionId: world.ids.shared, query: combined() },
  });
  ids.combined = question.id;
  ids.revision = question.revision;
  const dashboard = await admin.ok(dashboardRoutes.create, {
    body: { name: "Orders", collectionId: world.ids.shared },
  });
  ids.card = newId();
  const saved = await admin.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      revision: dashboard.revision,
      name: "Orders",
      description: null,
      parameters: [],
      tabs: [],
      cards: [
        {
          id: ids.card,
          tabId: null,
          kind: "question",
          questionId: ids.combined,
          x: 0,
          y: 0,
          w: 6,
          h: 4,
          wiring: [],
        },
      ],
    },
  });
  ids.dashboard = dashboard.id;
  ids.dashboardRevision = saved.revision;
}, 120_000);
afterAll(() => world?.stop());

type Route = "question" | "card" | "query";
const ROUTES: Route[] = ["question", "card", "query"];

/** What a window asks: its view, its part of the list, and the reading it goes on from. */
interface Ask {
  view: TableView;
  window: ViewWindow;
  reading: string | null;
}

/** A route's answer: `ok`, or the error it refused with (its code, words, and the reading's reason). */
async function asked(
  who: TestClient,
  route: Route,
  shape: "whole" | "window",
  ask: Partial<Ask> = {},
): Promise<{ code: string; message?: string; reading?: unknown }> {
  const request = (() => {
    const window: Ask = { view: VIEW, window: FIRST, reading: null, ...ask };
    switch (route) {
      case "question":
        return shape === "whole"
          ? rawRequest(world.server, who, runRoutes.question, {
              params: { id: ids.combined },
              body: {},
            })
          : rawRequest(world.server, who, runRoutes.questionWindow, {
              params: { id: ids.combined },
              body: { revision: ids.revision, ...window },
            });
      case "card":
        return shape === "whole"
          ? rawRequest(world.server, who, runRoutes.dashboard, {
              params: { id: ids.dashboard },
              body: { cardIds: [ids.card] },
            })
          : rawRequest(world.server, who, runRoutes.cardWindow, {
              params: { id: ids.dashboard, cardId: ids.card },
              body: {
                revision: ids.dashboardRevision,
                questionRevision: ids.revision,
                ...window,
              },
            });
      case "query":
        return shape === "whole"
          ? rawRequest(world.server, who, runRoutes.adHoc, { body: { query: combined() } })
          : rawRequest(world.server, who, runRoutes.queryWindow, {
              body: { query: combined(), ...window },
            });
    }
  })();
  const response = await request;
  const text = await response.text();
  if (response.status !== 200) {
    const { error } = JSON.parse(text) as {
      error: { code: string; message: string; details?: { reading?: unknown } };
    };
    return { code: error.code, message: error.message, reading: error.details?.reading };
  }
  const events = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RunEvent);
  // A dashboard's run answers each card on its own, keyed by the card.
  const error = events.find((event) => event.type === "error");
  if (error?.type !== "error") return { code: "ok" };
  const { code, message, details } = error.error;
  return { code, message, reading: (details as { reading?: unknown } | undefined)?.reading };
}

describe("a question over several data sources", () => {
  it("says in its result that its table does not read on, and why", async () => {
    const result = await runResult(world.clients.builder, runRoutes.question, {
      params: { id: ids.combined },
      body: {},
    });
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBe(2);
    expect(result.readsOn).toEqual({ code: "several-sources", message: SEVERAL_SOURCES });
    // The same question of one data source reads on.
    const one = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: world.table("shop", "orders") },
    });
    expect(one.truncated).toBe(true);
    expect(one.readsOn).toBe(true);
  });

  it.each(ROUTES)("refuses a window on the %s route in the same words", async (route) => {
    expect(await asked(world.clients.builder, route, "window")).toEqual({
      code: "unsupported",
      message: SEVERAL_SOURCES,
      reading: "several-sources",
    });
  });

  it("refuses in the same words whatever the window asks and whatever reading it names", async () => {
    // A reading of one data source's table, whose token a window of the question sends.
    const single = await runEvents(world.clients.builder, runRoutes.queryWindow, {
      body: { query: world.table("shop", "orders"), view: VIEW, window: FIRST, reading: null },
    });
    const end = single.find((event) => event.type === "window");
    if (end?.type !== "window") throw new Error(`No window: ${JSON.stringify(single)}`);
    const asks: Partial<Ask>[] = [
      { view: { version: 1, sort: [{ column: "status", direction: "desc" }] } },
      {
        view: {
          version: 1,
          sort: [],
          groups: {
            by: [{ kind: "value", column: "status" }],
            aggregates: [{ name: "orders", of: { kind: "rows" } }],
            sort: [],
          },
        },
        window: { part: "groups", parent: [], after: null, skip: 0, limit: 50 },
      },
      {
        view: { version: 1, sort: [], totals: [{ name: "orders", of: { kind: "rows" } }] },
        window: { part: "totals" },
      },
      { view: { version: 1, sort: [{ column: "no such column", direction: "asc" }] } },
      { reading: end.reading.token },
      { reading: "not a reading" },
    ];
    for (const route of ROUTES) {
      for (const ask of asks) {
        const answer = await asked(world.clients.builder, route, "window", ask);
        expect({ route, ask, answer }).toEqual({ route, ask, answer: REASON });
      }
    }
  });
});

/**
 * Who learns that its table does not read on: whoever may run it, on that
 * route. Whoever may not is refused as running it refuses them, and learns
 * nothing of what it reads.
 *
 * | Person | Question | Card | Query |
 * | --- | --- | --- | --- |
 * | admin, analyst, builder, regional | the reason | the reason | the reason |
 * | viewer | the reason | the reason | refused: no `query` to compose one |
 * | shopOnly, notAccounts | refused: Ledger's `accounts` is not theirs | refused | refused: no such table |
 */
const TABLE: Record<CombinedPerson, Record<Route, string>> = {
  admin: { question: "reason", card: "reason", query: "reason" },
  analyst: { question: "reason", card: "reason", query: "reason" },
  builder: { question: "reason", card: "reason", query: "reason" },
  regional: { question: "reason", card: "reason", query: "reason" },
  viewer: { question: "reason", card: "reason", query: "forbidden" },
  shopOnly: { question: "forbidden", card: "forbidden", query: "invalid-query" },
  notAccounts: { question: "forbidden", card: "forbidden", query: "invalid-query" },
};

describe("who learns that a question over several data sources does not read on", () => {
  for (const [person, row] of Object.entries(TABLE) as [CombinedPerson, Record<Route, string>][]) {
    it(`for ${person}: a window on each route`, async () => {
      const who = world.clients[person];
      for (const route of ROUTES) {
        const window = await asked(who, route, "window");
        const expected = row[route];
        if (expected === "reason") {
          expect([route, window]).toEqual([route, REASON]);
          // They may run it: the whole answer comes.
          expect([route, (await asked(who, route, "whole")).code]).toEqual([route, "ok"]);
        } else {
          expect([route, window.code]).toEqual([route, expected]);
          expect(window.reading).toBeUndefined();
          expect(window.message).not.toBe(SEVERAL_SOURCES);
          // Refused as running it refuses them, in the same words.
          const whole = await asked(who, route, "whole");
          expect([route, window]).toEqual([route, whole]);
        }
      }
    });
  }
});
