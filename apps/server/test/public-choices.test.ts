import { DatabaseSync } from "node:sqlite";
import {
  AUTOMATIC_UNIT,
  call,
  col,
  dashboardRoutes,
  type Expr,
  lit,
  newId,
  publicLinkRoutes as manage,
  type Query,
  type QueryColumn,
  questionRoutes,
  type ResultSet,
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

  it("is not made of bins only the whole table would size, and the one sharing it is told why", async () => {
    const { admin } = world.clients;
    const id = await save("Visits by amount", visits(bins({ count: 10 }), shown));
    const refused = await admin.fails(
      manage.preview,
      { body: { kind: "question", id } },
      "invalid-query",
    );
    expect(refused.message).toBe(
      "Give the bins of “Visits by amount” a width, or filter them to a range, before you share it.",
    );

    // On a dashboard, the card is left out, unless a filter it is wired to starts with a range.
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Visits", collectionId: world.ids.shared },
    });
    const amount = {
      id: "amount",
      name: "Amount",
      slug: "amount",
      type: "number" as const,
      operator: "between" as const,
    };
    const document = documentOf(made);
    const card = {
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId: id,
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
    };
    const omittedWith = async (revision: number, parameter: object) => {
      const params = { id: made.id };
      const saved = await admin.ok(dashboardRoutes.save, {
        params,
        body: { ...document, revision, parameters: [{ ...amount, ...parameter }], cards: [card] },
      });
      const target = { kind: "dashboard" as const, ...params };
      const { omitted } = await admin.ok(manage.preview, { body: target });
      return { omitted, revision: saved.revision };
    };
    const open = await omittedWith(made.revision, {});
    expect(open.omitted).toEqual(["Visits by amount"]);
    expect((await omittedWith(open.revision, { default: [0, 59] })).omitted).toEqual([]);
  });
});
