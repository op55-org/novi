import {
  AUTO_VISUALIZATION,
  col,
  dashboardRoutes,
  newId,
  type OwnedQuestion,
  questionRoutes,
  resultRows,
  runRoutes,
} from "@novi/core";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions, revisions } from "../src/db/schema.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Questions that belong to a dashboard are part of its document: made,
 * changed, and put in the trash only by its save, in the save's own
 * transaction, each authorized as a query the saver composed; the
 * dashboard's runs and value lists read them as saved.
 */

describe("the dashboard's save", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  const board = async (name: string) =>
    world.analyst.ok(dashboardRoutes.create, {
      body: { name, collectionId: world.ids.shared },
    });
  const history = async (id: string) =>
    (
      await world.server.services.db
        .select({ revision: revisions.revision })
        .from(revisions)
        .where(and(eq(revisions.entityType, "question"), eq(revisions.entityId, id)))
        .orderBy(asc(revisions.revision))
    ).map((row) => row.revision);

  it("makes, changes, and keeps its questions with the dashboard", async () => {
    const made = await board("Weekly");
    const own = await addOwnedQuestion(world.analyst, made.id, {
      name: "Weekly orders",
      query: world.orders(),
    });
    expect(own.dashboard.revision).toBe(made.revision + 1);
    expect(await history(own.id)).toEqual([1]);

    // Changed in the dashboard's document, with the revision read.
    const document = documentOf(own.dashboard);
    const changed: OwnedQuestion = {
      ...(document.questions?.[0] as OwnedQuestion),
      name: "Weekly orders by region",
      query: {
        ...world.orders(),
        stages: [{ breakouts: [{ name: "region", expr: col("region") }] }],
      },
    };
    const saved = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...document, questions: [changed] },
    });
    expect(saved.questions).toEqual([{ ...changed, revision: 2 }]);
    const read = await world.analyst.ok(questionRoutes.get, { params: { id: own.id } });
    expect(read).toMatchObject({ name: "Weekly orders by region", revision: 2 });
    expect(read.resultColumns.map((column) => column.name)).toEqual(["region"]);
    expect(await history(own.id)).toEqual([1, 2]);

    // Listed as it is, or left out, it is kept as it is.
    const again = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...documentOf(saved), name: "Weekly, again" },
    });
    const without = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...documentOf(again), questions: [] },
    });
    expect(without.questions).toEqual(saved.questions);
    expect(await history(own.id)).toEqual([1, 2]);

    // Taken off every card, it goes to the trash with the save.
    const removed = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...documentOf(without), cards: [], questions: [] },
    });
    expect(removed.questions).toEqual([]);
    expect((await world.analyst.ok(questionRoutes.get, { params: { id: own.id } })).archived).toBe(
      true,
    );
    expect(await history(own.id)).toEqual([1, 2, 3]);
  });

  it("refuses a change to one of its questions over a revision since", async () => {
    const made = await board("Stale");
    const own = await addOwnedQuestion(world.analyst, made.id, {
      name: "Stale numbers",
      query: world.orders(),
    });
    const document = documentOf(own.dashboard);
    const question = document.questions?.[0] as OwnedQuestion;
    // The question comes back from the trash at a newer revision, as a restore leaves it.
    await world.server.services.db
      .update(questions)
      .set({ revision: 5 })
      .where(eq(questions.id, own.id));
    const error = await world.analyst.fails(
      dashboardRoutes.save,
      {
        params: { id: made.id },
        body: { ...document, questions: [{ ...question, name: "Late" }] },
      },
      "conflict",
    );
    expect(error.message).toMatch(/Someone changed the question “Late”/);
    expect((await world.analyst.ok(questionRoutes.get, { params: { id: own.id } })).name).toBe(
      "Stale numbers",
    );
  });

  it("makes nothing when the save is refused", async () => {
    const made = await board("Refused");
    const id = newId();
    const response = await world.analyst.call(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...documentOf(made),
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: id,
            x: 0,
            y: 0,
            w: 6,
            h: 4,
            // A wire to a column the question does not have.
            wiring: [
              {
                parameterId: "p",
                target: { type: "column", stage: 0, column: col("no_such_column") },
              },
            ],
          },
        ],
        parameters: [{ id: "p", name: "P", slug: "p", type: "text" }],
        questions: [
          {
            id,
            name: "Never made",
            description: null,
            query: world.orders(),
            visualization: AUTO_VISUALIZATION,
          },
        ],
      },
    });
    expect(response.body).toMatchObject({ error: { code: "invalid-query" } });
    await world.admin.fails(questionRoutes.get, { params: { id } }, "not-found");
  });

  it("refuses a question no card shows, or one that is not the dashboard's", async () => {
    const made = await board("Loose");
    const loose = await world.analyst.call(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...documentOf(made),
        questions: [
          {
            id: newId(),
            name: "On no card",
            description: null,
            query: world.orders(),
            visualization: AUTO_VISUALIZATION,
          },
        ],
      },
    });
    expect(loose.body).toMatchObject({ error: { code: "invalid-request" } });
    const theirs = await world.analyst.call(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...documentOf(made),
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: world.ids.ordersQuestion,
            x: 0,
            y: 0,
            w: 6,
            h: 4,
          },
        ],
        questions: [
          {
            id: world.ids.ordersQuestion,
            name: "Taken over",
            description: null,
            query: world.orders(),
            visualization: AUTO_VISUALIZATION,
          },
        ],
      },
    });
    expect(theirs.body).toMatchObject({ error: { code: "invalid-request" } });
    expect(
      (await world.admin.ok(questionRoutes.get, { params: { id: world.ids.ordersQuestion } })).name,
    ).toBe("Orders by region");
  });

  it("authorizes each question it makes or changes as a query the saver composed", async () => {
    const made = await world.seller.ok(dashboardRoutes.create, {
      body: { name: "Seller's board", collectionId: world.ids.salesTeam },
    });
    // The seller may query orders, may not see salaries, and may not write SQL.
    for (const [query, code] of [
      [world.table("salaries"), "invalid-query"],
      [world.native("select 1"), "forbidden"],
    ] as const) {
      const id = newId();
      const refused = await world.seller.call(dashboardRoutes.save, {
        params: { id: made.id },
        body: {
          ...documentOf(made),
          cards: [
            { id: newId(), tabId: null, kind: "question", questionId: id, x: 0, y: 0, w: 6, h: 4 },
          ],
          questions: [
            { id, name: "Not mine", description: null, query, visualization: AUTO_VISUALIZATION },
          ],
        },
      });
      expect(refused.body).toMatchObject({ error: { code } });
      await world.admin.fails(questionRoutes.get, { params: { id } }, "not-found");
    }
    const own = await addOwnedQuestion(world.seller, made.id, {
      name: "My orders",
      query: world.orders(),
    });
    // Nor change one's query to read what they may not.
    const document = documentOf(own.dashboard);
    await world.seller.fails(
      dashboardRoutes.save,
      {
        params: { id: made.id },
        body: {
          ...document,
          questions: [{ ...(document.questions?.[0] as OwnedQuestion), query: world.native() }],
        },
      },
      "forbidden",
    );
    expect((await world.seller.ok(questionRoutes.get, { params: { id: own.id } })).query).toEqual(
      world.orders(),
    );
  });

  it("trashes only questions the cards read showed, and not one someone else just made", async () => {
    const made = await board("Shared work");
    const first = await addOwnedQuestion(world.analyst, made.id, {
      name: "Kept by its card",
      query: world.orders(),
    });
    // Two editors read the dashboard; one adds a question and saves first.
    const read = first.dashboard;
    const second = await addOwnedQuestion(world.admin, made.id, {
      name: "Made by the other",
      query: world.orders(),
    });
    // The other's save from the earlier read is refused, so it trashes nothing of theirs.
    await world.analyst.fails(
      dashboardRoutes.save,
      { params: { id: made.id }, body: { ...documentOf(read), name: "Mine" } },
      "conflict",
    );
    const live = await world.analyst.ok(questionRoutes.get, { params: { id: second.id } });
    expect(live.archived).toBe(false);

    // A question of the dashboard that is on no card (restored from the trash) is left alone.
    const loose = await addOwnedQuestion(world.analyst, made.id, {
      name: "Loose",
      query: world.orders(),
    });
    const offCard = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...documentOf(loose.dashboard),
        cards: documentOf(loose.dashboard).cards.filter((card) => card.id !== loose.cardId),
        questions: (loose.dashboard.questions ?? []).filter((question) => question.id !== loose.id),
      },
    });
    const restored = await world.analyst.ok(questionRoutes.restore, {
      params: { id: loose.id },
      body: {
        revision: (await world.analyst.ok(questionRoutes.get, { params: { id: loose.id } }))
          .revision,
      },
    });
    expect(restored.archived).toBe(false);
    await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...documentOf(offCard), name: "Saved again" },
    });
    expect(
      (await world.analyst.ok(questionRoutes.get, { params: { id: loose.id } })).archived,
    ).toBe(false);
  });

  it("shows its questions inline only to who may see them", async () => {
    const made = await board("Pay");
    await addOwnedQuestion(world.analyst, made.id, {
      name: "Pay by grade",
      query: world.table("salaries"),
    });
    const asViewer = await world.viewer.ok(dashboardRoutes.get, { params: { id: made.id } });
    expect(asViewer.questions).toEqual([]);
    expect(asViewer.cards[0]).toMatchObject({ question: { available: false } });
    expect(JSON.stringify(asViewer)).not.toContain("salaries");
    const asAnalyst = await world.analyst.ok(dashboardRoutes.get, { params: { id: made.id } });
    expect(asAnalyst.questions.map((question) => question.name)).toEqual(["Pay by grade"]);
  });
});

describe("the dashboard's runs and value lists", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld();
  }, 120_000);
  afterAll(() => world?.stop());

  it("run a question that belongs to the dashboard and list its values, as saved", async () => {
    const analyst = world.clients.analyst;
    const made = await analyst.ok(dashboardRoutes.create, {
      body: { name: "Owned runs", collectionId: world.ids.shared },
    });
    const statuses = {
      ...world.table("orders"),
      stages: [{ breakouts: [{ name: "status", expr: col("status") }] }],
    };
    const prepared = await analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...documentOf(made),
        parameters: [
          {
            id: "status",
            name: "Status",
            slug: "status",
            type: "text",
            values: { source: "targets" },
          },
        ],
      },
    });
    const own = await addOwnedQuestion(analyst, made.id, {
      name: "Statuses",
      query: statuses,
      wiring: [
        { parameterId: "status", target: { type: "column", stage: 0, column: col("status") } },
      ],
    });
    expect(own.dashboard.revision).toBe(prepared.revision + 1);
    const expected = (
      world.sample.prepare("SELECT DISTINCT status FROM orders ORDER BY status").all() as {
        status: string;
      }[]
    ).map((row) => row.status);

    const events = await runEvents(analyst, runRoutes.dashboard, {
      params: { id: made.id },
      body: { cardIds: [own.cardId] },
    });
    const result = events.find((event) => event.type === "result");
    expect(
      result?.type === "result"
        ? resultRows(result.result)
            .map((row) => row.status)
            .sort()
        : null,
    ).toEqual(expected);

    const filtered = await runEvents(analyst, runRoutes.dashboard, {
      params: { id: made.id },
      body: { cardIds: [own.cardId], parameters: { status: [expected[0] ?? ""] } },
    });
    const one = filtered.find((event) => event.type === "result");
    expect(one?.type === "result" ? resultRows(one.result).map((row) => row.status) : null).toEqual(
      [expected[0]],
    );

    const values = await analyst.ok(runRoutes.parameterValues, {
      params: { id: made.id, parameterId: "status" },
      body: {},
    });
    expect(values.values.map((value) => value.value)).toEqual(expected);
  });
});
