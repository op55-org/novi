import {
  AUTO_VISUALIZATION,
  attr,
  call,
  col,
  type DataGrant,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  publicLinkRoutes as links,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  runRoutes,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboards } from "../src/db/schema.ts";
import { documentOf } from "./support/dashboards.ts";
import { sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What the review of a public link says to look at before anyone can open
 * it, by the names of its cards: data not everyone in Novi can see all of,
 * a question or a dashboard not everyone can open, single rows, SQL, and
 * what is left out with why.
 */

let w: World;
beforeAll(async () => {
  w = await buildWorld({ rows: true });
  await sharing(w.admin);
  const params = { id: w.ids.source };
  const { revision, grants } = await w.admin.ok(permissionRoutes.data, { params });
  // Everyone sees customers, but only their own.
  const own: DataGrant = {
    groupId: EVERYONE_GROUP_ID,
    datasourceId: w.ids.source,
    scope: { kind: "table", tableId: w.ids.customers },
    level: "view",
    rowPolicy: call("=", [col("name"), attr("name")]),
  };
  await w.admin.ok(permissionRoutes.replaceData, {
    params,
    body: { revision, grants: [...grants, own] },
  });
});
afterAll(async () => w?.server.stop());

const count: Stage = { aggregations: [{ name: "n", expr: call("count", []) }] };
const perRegion: Stage = {
  ...count,
  breakouts: [{ name: "region_group", displayName: "Sales region", expr: col("region") }],
};
const on = (query: StructuredQuery, ...stages: Stage[]): StructuredQuery => ({ ...query, stages });
const built = (questionId: string, ...stages: Stage[]): StructuredQuery =>
  on({ ...w.orders(), source: { type: "question", questionId } }, ...stages);
const save = async (name: string, query: Query) =>
  (await w.admin.ok(questionRoutes.create, { body: { name, collectionId: w.ids.shared, query } }))
    .id;

/** The review of a dashboard of these questions, in order; `byName` filters one by its customer. */
async function review(ids: string[], byName: string[] = []) {
  const made = await w.admin.ok(dashboardRoutes.create, {
    body: { name: "Overview", collectionId: w.ids.shared },
  });
  const params = { id: made.id };
  await w.admin.ok(dashboardRoutes.save, {
    params,
    body: {
      ...documentOf(made),
      parameters: [{ id: "who", slug: "who", name: "Customer", type: "text" }],
      cards: ids.map((questionId, i) => ({
        id: newId(),
        kind: "question" as const,
        questionId,
        tabId: null,
        x: 0,
        y: 4 * i,
        w: 12,
        h: 4,
        wiring: byName.includes(questionId)
          ? [
              {
                parameterId: "who",
                target: {
                  type: "column" as const,
                  stage: 0,
                  column: col("name", { via: ["customer_id"] }),
                },
              },
            ]
          : [],
      })),
    },
  });
  return () => w.admin.ok(links.preview, { body: { kind: "dashboard", id: made.id } });
}
const names = (cards: { text: string }[]) => cards.map(({ text }) => text);

describe("what a review says to look at", () => {
  it("names the cards of each kind, and none that is only a summary everyone sees", async () => {
    // What a question in SQL returns is known once it has run.
    const saved = { params: { id: w.ids.nativeQuestion }, body: {} };
    await runResult(w.admin, runRoutes.question, saved);
    const summary = await save("Orders per region", on(w.orders(), perRegion));
    const cards = [
      summary,
      await save("Order list", on(w.orders(), { limit: 10 })),
      await save("Customer count", on(w.table("customers"), count)),
      await save("Regions, listed", built(summary, {})),
      await save("Orders, two steps", on(w.orders(), perRegion, {})),
      await save("Orders, by a question", built(w.ids.ordersQuestion, {})),
      await save("Rows of SQL, counted", built(w.ids.nativeQuestion, count)),
      w.ids.salariesQuestion,
      w.ids.nativeQuestion,
    ];
    const filtered = await save("Orders for a customer", on(w.orders(), count));
    const { care } = await (await review([...cards, filtered], [filtered]))();
    expect({
      restricted: names(care.restricted),
      rows: names(care.rows),
      sql: names(care.sql),
      broken: care.broken,
    }).toEqual({
      // Rows limited, a schema refused, SQL that needs the whole source, a filter on limited rows.
      restricted: [
        "Customer count",
        "Rows of SQL, counted",
        "Salaries",
        "Raw SQL",
        "Orders for a customer",
      ],
      rows: ["Order list", "Orders, by a question", "Salaries"],
      sql: ["Rows of SQL, counted", "Raw SQL"],
      broken: [],
    });
  });

  it("says it of a question alone, by its name", async () => {
    const { care } = await w.admin.ok(links.preview, {
      body: { kind: "question", id: w.ids.salariesQuestion },
    });
    const own = [{ text: "Salaries" }];
    expect(care).toEqual({ closed: false, restricted: own, rows: own, sql: [], broken: [] });
  });

  it("counts where a card's question is, and where the dashboard is", async () => {
    const { admin, ids } = w;
    const mine = (await admin.me()).user.personalCollectionId;
    const count_ = on(w.orders(), count);
    const saved = async (name: string, collectionId: string) =>
      (await admin.ok(questionRoutes.create, { body: { name, collectionId, query: count_ } })).id;
    // One query, told apart by nothing but where each question is.
    const shared = await saved("Shared", ids.shared);
    const own = await saved("In my items", mine);
    const finance = await saved("In Finance", ids.finance);
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Places", collectionId: ids.shared },
    });
    const owned = {
      id: newId(),
      name: "The dashboard's own",
      description: null,
      query: count_,
      visualization: AUTO_VISUALIZATION,
    };
    await admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        ...documentOf(board),
        questions: [owned],
        cards: [shared, own, finance, owned.id].map((questionId, i) => ({
          id: newId(),
          kind: "question" as const,
          questionId,
          tabId: null,
          x: 0,
          y: 4 * i,
          w: 12,
          h: 4,
          wiring: [],
        })),
      },
    });
    const said = async (kind: "dashboard" | "question", id: string) => {
      const { care } = await admin.ok(links.preview, { body: { kind, id } });
      return { closed: care.closed, restricted: names(care.restricted) };
    };
    const elsewhere = ["In my items", "In Finance"];
    expect(await said("dashboard", board.id)).toEqual({ closed: false, restricted: elsewhere });
    expect(await said("question", shared)).toEqual({ closed: false, restricted: [] });
    expect(await said("question", own)).toEqual({ closed: false, restricted: ["In my items"] });
    // Its own question is where the dashboard is, which is said once.
    await w.server.services.db
      .update(dashboards)
      .set({ collectionId: ids.finance })
      .where(eq(dashboards.id, board.id));
    expect(await said("dashboard", board.id)).toEqual({ closed: true, restricted: elsewhere });
    expect(await said("question", owned.id)).toEqual({
      closed: false,
      restricted: ["The dashboard's own"],
    });
  });

  it("gives why a card is left out, and names columns as the question's table does", async () => {
    const gone = await save("Returns", on(w.orders(), count));
    const kept = await save("Orders each region", on(w.orders(), perRegion));
    const read = await review([kept, gone]);
    await w.admin.ok(questionRoutes.trash, { params: { id: gone }, body: { revision: 1 } });
    const { omitted, contents, changes, care } = await read();
    expect(omitted).toEqual([{ text: "Returns", why: "Restore this question before sharing it." }]);
    expect(contents.questions.map(({ outputs }) => outputs)).toEqual([["Count", "Sales region"]]);
    // Nothing was published to compare with.
    expect(changes).toEqual([]);
    expect(care.rows).toEqual([]);
  });
});
