import { DatabaseSync } from "node:sqlite";
import {
  AUTOMATIC_UNIT,
  call,
  col,
  dashboardRoutes,
  type Expr,
  lit,
  publicLinkRoutes as manage,
  newId,
  type ParameterValues,
  type Query,
  type QueryColumn,
  questionRoutes,
  type ResultSet,
  type Stage,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { documentOf } from "./support/dashboards.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * What a public page draws follows what it shows and nothing else: a row
 * its questions leave out changes neither the unit of its times nor the
 * width of its bins.
 */

let world: SampleWorld;
let guest: TestClient;

/** Changes the sample's rows and has the source read again, profiles included. */
async function changing(change: (db: DatabaseSync) => void) {
  const { services } = world.server;
  const writer = new DatabaseSync(world.samplePath);
  try {
    change(writer);
  } finally {
    writer.close();
  }
  await queueSync(services, services.db, world.ids.source);
  await services.jobs.runDue();
}

/** A row left out of every question here: years before the others, and far larger. */
const addHidden = () =>
  changing((db) => db.exec("INSERT INTO visits VALUES (61, '2021-01-01 00:00:00', 20000)"));
const removeHidden = () => changing((db) => db.exec("DELETE FROM visits WHERE id > 60"));

beforeAll(async () => {
  world = await buildSampleWorld();
  guest = world.server.client();
  await sharing(world.clients.admin);
  // One visit a minute for an hour, of 0 to 59.
  await changing((db) =>
    db.exec(`CREATE TABLE visits (id INTEGER PRIMARY KEY, created_at DATETIME NOT NULL, amount INTEGER NOT NULL);
      INSERT INTO visits
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 59)
      SELECT i + 1, datetime('2025-11-02 05:00:00', '+' || i || ' minutes'), i FROM n`),
  );
}, 120_000);
afterAll(() => world?.stop());

const automatic = call("time-bucket", [col("created_at")], { unit: AUTOMATIC_UNIT });
const bins = (options: Record<string, number>) => call("bin", [col("amount")], options);
const shown = call("<=", [col("id"), lit(60)]);
const amounts = call("between", [col("amount"), lit(0), lit(59)]);
const hour = call("time-range", [
  col("created_at"),
  lit("2025-11-02T05:00:00Z", "datetime"),
  lit("2025-11-02T06:00:00Z", "datetime"),
]);
const visits = (expr: Expr, ...filters: Expr[]): StructuredQuery => ({
  ...world.table("visits"),
  stages: [
    {
      filters,
      breakouts: [{ name: "at", expr }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});
const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;

/** What an answer's groups are, and the rows in all of them. */
const drawn = (result: ResultSet | string) => {
  if (typeof result === "string") return result;
  const { unit, binning }: Pick<QueryColumn, "unit" | "binning"> = result.columns[0] ?? {};
  const counts = result.data[1];
  const rows = Array.isArray(counts) ? counts.map(Number).reduce((a, b) => a + b, 0) : 0;
  return { cut: unit ?? binning, groups: result.rowCount, rows };
};

describe("a public page", () => {
  it.each<[string, () => StructuredQuery, unknown]>([
    [
      "groups times by the default unit where it shows no period",
      () => visits(automatic, shown),
      { cut: "month", groups: 1, rows: 60 },
    ],
    [
      "groups times by the unit its own period fits",
      () => visits(automatic, shown, hour),
      { cut: "minute", groups: 60, rows: 60 },
    ],
    [
      "sizes bins by the range it shows",
      () => visits(bins({ count: 10 }), amounts),
      { cut: { width: 10, origin: 0 }, groups: 6, rows: 60 },
    ],
    [
      "keeps bins of a width someone chose",
      () => visits(bins({ width: 20 }), shown),
      { cut: { width: 20, origin: 0 }, groups: 3, rows: 60 },
    ],
  ])("%s, whatever its table holds besides", async (_, query, expected) => {
    const link = await makeLink(world.clients.admin, {
      kind: "question",
      id: await save("The first sixty visits", query()),
    });
    const page = await guest.ok(visitorRoutes.page, {}, link.options);
    const read = async () =>
      drawn(await answer(guest, link, page.publicationId, page.cards[0]?.id ?? ""));
    expect(await read()).toEqual(expected);
    await addHidden();
    try {
      expect(await read()).toEqual(expected);
    } finally {
      await removeHidden();
    }
  });

  const tens = bins({ count: 10 });
  const count = { name: "count", expr: call("count", []) };

  it.each<[string, string, () => StructuredQuery | Promise<StructuredQuery>]>([
    ["shows", ", or filter them to a range,", () => visits(tens, shown)],
    [
      "filters by",
      "",
      () => ({
        ...visits(tens),
        stages: [{ filters: [call("=", [tens, lit(50)]), amounts], aggregations: [count] }],
      }),
    ],
    [
      "computes from",
      "",
      () => ({
        ...visits(tens),
        stages: [
          { custom: [{ name: "twice", expr: call("*", [tens, lit(2)]) }], filters: [amounts] },
        ],
      }),
    ],
    [
      "reads in a later step",
      "",
      () => {
        const query = visits(tens, amounts);
        const kept: Stage = { filters: [call(">", [col("count"), lit(3)])] };
        return { ...query, stages: [...query.stages, kept] };
      },
    ],
    [
      "reads from a saved question",
      "",
      async () => ({
        ...visits(tens),
        source: { type: "question", questionId: await save("Bins", visits(tens, amounts)) },
        stages: [{}],
      }),
    ],
  ])(
    "is not made of a number of bins it %s, where only the whole table would size them",
    async (_, how, query) => {
      const { admin } = world.clients;
      const id = await save("Visits by amount", await query());
      const refused = await admin.fails(
        manage.preview,
        { body: { kind: "question", id } },
        "invalid-query",
      );
      expect(refused.message).toBe(
        `Give the bins of “Visits by amount” a width${how} before you share it.`,
      );
    },
  );

  describe("of a dashboard", () => {
    const amount = {
      id: "amount",
      name: "Amount",
      slug: "amount",
      type: "number" as const,
      operator: "between" as const,
    };
    const card = (questionId: string) => ({
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId,
      x: 0,
      y: 0,
      w: 4,
      h: 4,
      wiring: [
        {
          parameterId: amount.id,
          target: { type: "column" as const, stage: 0, column: col("amount") },
        },
      ],
    });
    /** A dashboard of one card, its bins filtered by a filter that is as `parameter` says. */
    const board = async (parameter: object, query = visits(tens, shown)) => {
      const { admin } = world.clients;
      const made = await admin.ok(dashboardRoutes.create, {
        body: { name: "Visits", collectionId: world.ids.shared },
      });
      const params = { id: made.id };
      const cards = [card(await save("Visits by amount", query))];
      await admin.ok(dashboardRoutes.save, {
        params,
        body: {
          ...documentOf(made),
          revision: made.revision,
          parameters: [{ ...amount, ...parameter }],
          cards,
        },
      });
      return { target: { kind: "dashboard" as const, ...params }, cardId: cards[0]?.id ?? "" };
    };
    const byRequired =
      "Give the bins of “Visits by amount” a width, or make the filter “Amount” required, before you share it.";
    const byRange =
      "Give the bins of “Visits by amount” a width, or filter them to a range, before you share it.";

    it.each<[string, object, string]>([
      ["that starts with no range", {}, byRequired],
      ["that a visitor may clear", { default: [0, 59] }, byRequired],
      ["that gives one end", { operator: "greater-than", required: true, default: 0 }, byRange],
      ["that opens with one end of its range", { required: true, default: 10 }, byRange],
      ["that would open with one end, were it required", { default: 10 }, byRange],
    ])(
      "leaves out a card sized by a filter %s, and says what to do",
      async (_, parameter, repair) => {
        const { target } = await board(parameter);
        const { omitted, repairs } = await world.clients.admin.ok(manage.preview, { body: target });
        expect({ omitted, repairs }).toEqual({
          omitted: [{ text: "Visits by amount" }],
          repairs: [repair],
        });
      },
    );

    it("shows a card sized by a required filter, however a visitor sets it", async () => {
      const { target, cardId } = await board({ required: true, default: [0, 59] });
      const link = await makeLink(world.clients.admin, target);
      expect(link.preview.omitted).toEqual([]);
      expect(link.preview.repairs).toBeUndefined();
      const page = await guest.ok(visitorRoutes.page, {}, link.options);
      const read = async (parameters?: ParameterValues) =>
        drawn(await answer(guest, link, page.publicationId, cardId, parameters));
      expect(await read()).toEqual({ cut: { width: 10, origin: 0 }, groups: 6, rows: 60 });
      expect(await read({ amount: [10, 14] })).toEqual({
        cut: { width: 0.5, origin: 10 },
        groups: 5,
        rows: 5,
      });
      // No number is both, and no row either way.
      expect(await read({ amount: [59, 0] })).toMatchObject({ groups: 0, rows: 0 });
      // One end alone is no range: the page asks for the other.
      expect(await read({ amount: 10 })).toBe("Choose where the range starts and where it ends.");
    });

    it("shows a card whose question has a range of its own, whatever its filters leave of it", async () => {
      const { target, cardId } = await board({}, visits(tens, amounts));
      const link = await makeLink(world.clients.admin, target);
      const page = await guest.ok(visitorRoutes.page, {}, link.options);
      const read = async (parameters?: ParameterValues) =>
        drawn(await answer(guest, link, page.publicationId, cardId, parameters));
      expect(await read()).toMatchObject({ groups: 6, rows: 60 });
      expect(await read({ amount: 30 })).toMatchObject({ rows: 30 });
      expect(await read({ amount: [100, 200] })).toMatchObject({ groups: 0, rows: 0 });
    });
  });
});
