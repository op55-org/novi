import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  dashboardRoutes,
  newId,
  publicLinkRoutes,
  questionRoutes,
  runRoutes,
  visitorRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publicLinks, questions } from "../src/db/schema.ts";
import { documentOf } from "./support/dashboards.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";

describe("a published dashboard built on saved SQL", () => {
  let world: SampleWorld;
  let database: DatabaseSync;
  beforeAll(async () => {
    world = await buildSampleWorld();
    await sharing(world.clients.admin);
    database = new DatabaseSync(world.samplePath);
    database.exec(
      "CREATE TABLE daily (orders INTEGER, returns INTEGER); INSERT INTO daily VALUES (120,8),(180,12)",
    );
  }, 60000);
  afterAll(async () => {
    database?.close();
    await world?.stop();
  });

  const view = (select: string) =>
    database.exec(`DROP VIEW IF EXISTS activity; CREATE VIEW activity AS ${select}`);
  async function publish(total = false) {
    // Each address can reuse a public answer to the same statement for one minute.
    world.server.clock.advance(61_000);
    view("SELECT orders, returns FROM daily");
    const { admin } = world.clients;
    const collectionId = world.ids.shared;
    const source = await admin.ok(questionRoutes.create, {
      body: { collectionId, name: "Activity", query: world.native("select * from activity") },
    });
    const params = { id: source.id };
    const run = () => runResult(admin, runRoutes.question, { params, body: { fresh: true } });
    await run();
    const child = await admin.ok(questionRoutes.create, {
      body: {
        collectionId,
        name: "Order report",
        query: {
          ...world.table("daily"),
          source: { type: "question", questionId: source.id },
          stages: total
            ? [{ aggregations: [{ name: "Sales", expr: call("sum", [col("orders")]) }] }]
            : [{}],
        },
      },
    });
    const { id } = await admin.ok(dashboardRoutes.create, {
      body: { collectionId, name: "Orders" },
    });
    const board = await admin.ok(dashboardRoutes.get, { params: { id } });
    const cardId = newId();
    await admin.ok(dashboardRoutes.save, {
      params: { id },
      body: {
        ...documentOf(board),
        cards: [
          {
            id: cardId,
            tabId: null,
            kind: "question",
            questionId: child.id,
            x: 0,
            y: 0,
            w: 12,
            h: 5,
          },
        ],
      },
    });
    const target = { kind: "dashboard" as const, id };
    const link = await makeLink(admin, target);
    const visitor = world.server.client();
    const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
    return {
      linkId: link.id,
      params,
      run,
      revision: source.revision,
      signed: () =>
        runResult(admin, runRoutes.dashboard, {
          params: { id },
          body: { cardIds: [cardId], fresh: true },
        }),
      refused: () =>
        runError(admin, runRoutes.dashboard, {
          params: { id },
          body: { cardIds: [cardId], fresh: true },
        }),
      guest: () => answer(visitor, link, publicationId, cardId),
      changed: async () =>
        (await admin.ok(publicLinkRoutes.list, { query: target })).links[0]?.changed,
    };
  }

  it("uses refreshed columns for the same SQL after a reorder, without republishing", async () => {
    const { run, signed, guest, changed } = await publish(true);
    view("SELECT returns, orders FROM daily");
    await run();
    const expected = await signed();
    expect(expected.data).toEqual([[300]]);
    expect(await guest()).toMatchObject({ data: expected.data });
    expect(await changed()).toBe(false);
  });

  it("reads the same SQL's columns by name after a reorder nobody ran it again for", async () => {
    const { signed, guest, changed } = await publish(true);
    view("SELECT returns, orders FROM daily");
    expect((await signed()).data).toEqual([[300]]);
    expect(await guest()).toMatchObject({ data: [[300]] });
    expect(await changed()).toBe(false);
  });

  it("refuses columns remembered without names once they move, until the SQL runs again", async () => {
    const { linkId, params, run, refused, guest } = await publish(true);
    const db = world.server.services.db;
    const unnamed = <T extends { reportedName?: string }>(columns: readonly T[] | null) =>
      (columns ?? []).map(({ reportedName: _, ...column }) => column);
    const [link] = await db.select().from(publicLinks).where(eq(publicLinks.id, linkId));
    const [saved] = await db.select().from(questions).where(eq(questions.id, params.id));
    if (!link || !saved) throw new Error("Missing the link or its SQL question");
    await db
      .update(publicLinks)
      .set({
        copy: {
          ...link.copy,
          questions: link.copy.questions.map((q) => ({
            ...q,
            snapshot: { ...q.snapshot, resultColumns: unnamed(q.snapshot.resultColumns) },
          })),
        },
      })
      .where(eq(publicLinks.id, linkId));
    await db
      .update(questions)
      .set({ resultColumns: unnamed(saved.resultColumns) })
      .where(eq(questions.id, params.id));
    // By place is right while the places stand.
    expect(await guest()).toMatchObject({ data: [[300]] });
    world.server.clock.advance(61_000);
    view("SELECT returns, orders FROM daily");
    // A visitor is told nothing of the question beneath the card.
    expect(await guest()).toBe("This question cannot be shown.");
    expect(await refused()).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/columns of “Activity” no longer match.*Run “Activity” again/),
    });
    await run();
    world.server.clock.advance(61_000);
    expect(await guest()).toMatchObject({ data: [[300]] });
  });

  it.each([
    ["adding a column", "SELECT orders, returns, 3 AS units FROM daily"],
    ["removing a column", "SELECT orders FROM daily"],
    ["changing a type", "SELECT orders, cast(returns AS TEXT) AS returns FROM daily"],
  ])("uses the same current columns as a signed-in reader after %s", async (_, select) => {
    const { run, signed, guest, changed } = await publish();
    view(select);
    await run();
    const expected = await signed();
    expect(await guest()).toMatchObject({
      columns: expected.columns.map(({ name, baseType }) => ({ name, baseType })),
      data: expected.data,
    });
    expect(await changed()).toBe(false);
  });

  it("never writes columns from a visitor's run back to the saved question", async () => {
    const { admin } = world.clients;
    const { id } = await admin.ok(questionRoutes.create, {
      body: { collectionId: world.ids.shared, name: "Daily", query: world.native("select 1 as n") },
    });
    const link = await makeLink(admin, { kind: "question", id });
    const guest = world.server.client();
    const page = await guest.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(guest, link, page.publicationId, page.cards[0]?.id ?? "")).toMatchObject({
      rowCount: 1,
    });
    expect((await admin.ok(questionRoutes.get, { params: { id } })).resultColumns).toEqual([]);
  });

  it.each(["edited", "trashed", "deleted"])(
    "keeps the published SQL when the source question is %s",
    async (action) => {
      const { admin } = world.clients;
      const { params, run, revision, guest, changed } = await publish(true);
      if (action === "edited") {
        await admin.ok(questionRoutes.update, {
          params,
          body: { revision, query: world.native("select 0 as private_value") },
        });
        await run();
      } else if (action === "trashed") {
        view("SELECT returns, orders FROM daily");
        await run();
        await admin.ok(questionRoutes.trash, { params, body: { revision } });
      } else {
        await world.server.services.db.delete(questions).where(eq(questions.id, params.id));
      }
      const result = await guest();
      if (typeof result === "string") throw new Error(result);
      expect(result.fromCache).toBe(false);
      expect(result.data).toEqual([[300]]);
      expect(await changed()).toBe(true);
    },
  );
});
