import { DatabaseSync } from "node:sqlite";
import { EngineInterrupted, EngineRestarted } from "@novi/connectors";
import {
  call,
  col,
  dashboardRoutes,
  newId,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  runRoutes,
  visitorRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { publicLinks, questions } from "../src/db/schema.ts";
import { documentOf } from "./support/dashboards.ts";
import { answer, makeLink, refuseRepeatedLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";

/** A change of a review that names this column. */
const showing = (name: string) => ({
  text: expect.any(String),
  names: expect.arrayContaining([name]),
});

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
      target,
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
    if (!link || !saved || !Array.isArray(saved.resultColumns))
      throw new Error("Missing the link or its SQL question");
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
    // The first description must match the saved display labels.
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
    expect(await changed()).toBe(_ === "removing a column");
  });

  it.each([
    ["interrupted", new EngineInterrupted()],
    ["restarted", new EngineRestarted()],
  ] as const)(
    "asks to retry a review when the engine is %s without reporting lost SQL outputs",
    async (_, failure) => {
      const { admin } = world.clients;
      const { id } = await admin.ok(questionRoutes.create, {
        body: {
          name: "Activity",
          collectionId: world.ids.shared,
          query: world.native("SELECT 3 AS units"),
        },
      });
      const lease = vi.spyOn(world.server.services.connections, "lease");
      try {
        lease.mockRejectedValueOnce(failure);
        const error = await admin.fails(
          publicLinkRoutes.preview,
          { body: { kind: "question", id } },
          "query-failed",
        );
        expect(error.message).toBe(failure.message);
      } finally {
        lease.mockRestore();
      }
    },
  );

  it("publishes new SQL source columns without needing a separate signed-in run", async () => {
    const { target } = await publish();
    view("SELECT orders, returns, 'extra' AS internal_note FROM daily");
    const link = await makeLink(world.clients.admin, target);
    expect(link.preview.changes).toContainEqual(showing("internal_note"));
    const visitor = world.server.client();
    const page = await visitor.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(visitor, link, page.publicationId, page.cards[0]?.id ?? "")).toMatchObject({
      data: [
        [120, 180],
        [8, 12],
        ["extra", "extra"],
      ],
    });
  });

  it("refuses a different engine name even where SQL folds it onto the old one", async () => {
    const { guest } = await publish();
    view("SELECT 999 AS ORDERS, returns FROM daily");
    expect(await guest()).toBe("This question cannot be shown.");
  });

  it("keeps added SQL source outputs out of a builder even after a signed-in run", async () => {
    const { run, guest, changed } = await publish();
    view("SELECT orders, 'private' AS internal_note, returns FROM daily");
    await run();
    expect(await guest()).toMatchObject({
      data: [
        [120, 180],
        [8, 12],
      ],
    });
    expect(await changed()).toBe(true);
  });

  it.each([
    ["first", "'private' AS internal_note,orders,returns"],
    ["middle", "orders,'private' AS internal_note,returns"],
    ["last", "orders,returns,'private' AS internal_note"],
    ["missing", "returns,'private' AS internal_note"],
  ])(
    "limits SQL to reported names before caching with an extra column %s",
    async (where, select) => {
      const { admin } = world.clients;
      view("SELECT orders, returns FROM daily");
      world.server.clock.advance(61_000);
      const query = world.native("select * from activity");
      const { id } = await admin.ok(questionRoutes.create, {
        body: { name: "Activity", collectionId: world.ids.shared, query },
      });
      const target = { kind: "question" as const, id };
      const link = await makeLink(admin, target);
      view(`SELECT ${select} FROM daily`);
      const visitor = world.server.client();
      const page = await visitor.ok(visitorRoutes.page, {}, link.options);
      const read = () => answer(visitor, link, page.publicationId, page.publicationId);
      const expected =
        where === "missing"
          ? [[8, 12]]
          : [
              [120, 180],
              [8, 12],
            ];
      expect(await read()).toMatchObject({ data: expected });
      expect(await read()).toMatchObject({ fromCache: true, data: expected });
      // Share offers an explicit review. Only that review can discover a changed view.
      expect((await admin.ok(publicLinkRoutes.list, { query: target })).links[0]).toMatchObject({
        changed: false,
        hasSql: true,
      });
      const review = await admin.ok(publicLinkRoutes.preview, {
        body: { ...target, linkId: link.id },
      });
      expect(review.changes).toContainEqual(showing("internal_note"));
      const other = await makeLink(admin, target);
      const next = await visitor.ok(visitorRoutes.page, {}, other.options);
      expect(
        JSON.stringify(await answer(visitor, other, next.publicationId, next.publicationId)),
      ).toContain("private");
      expect(await read()).toMatchObject({ data: expected });
    },
  );

  it("refuses a repeated SQL name on a public builder even at its checked place", async () => {
    const admin = world.clients.admin;
    const create = async (name: string, query: Query) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name, collectionId: world.ids.shared, query },
        })
      ).id;
    const sql = await create("Two amounts", world.native("SELECT 10 AS amount, 20 AS amount"));
    const signed = (id: string) =>
      runResult(admin, runRoutes.question, { params: { id }, body: { fresh: true } });
    const key = (await signed(sql)).columns[1]?.name ?? "";
    const id = await create("Second amount", {
      ...world.table("orders"),
      source: { type: "question", questionId: sql },
      stages: [{ fields: [col(key)] }],
    });
    expect((await signed(id)).data).toEqual([[20]]);
    await refuseRepeatedLink(admin, id);
  });

  it("refuses a confirmed name repeated by the engine", async () => {
    const { admin } = world.clients;
    view("SELECT orders, returns FROM daily");
    world.server.clock.advance(61_000);
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Activity",
        collectionId: world.ids.shared,
        query: world.native("select *, 4 as units from activity"),
      },
    });
    const link = await makeLink(admin, { kind: "question", id });
    view("SELECT orders, returns, 5 AS units FROM daily");
    const duplicate = await admin.ok(publicLinkRoutes.preview, {
      body: { kind: "question", id, linkId: link.id },
    });
    expect(duplicate.changes).toContainEqual({
      text: expect.stringMatching(/repeats$/),
      names: ["units"],
    });
    await admin.fails(
      publicLinkRoutes.publish,
      {
        params: { id: link.id },
        body: {
          target: duplicate.target,
          revision: duplicate.revision,
          linkRevision: 1,
          seal: duplicate.seal,
        },
      },
      "invalid-query",
    );
    const visitor = world.server.client();
    const page = await visitor.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(visitor, link, page.publicationId, page.publicationId)).toBe(
      "This question cannot be shown.",
    );
  });

  it("does not request gained fields through a table, saved question, join or filter until reviewed", async () => {
    const { admin } = world.clients;
    const { services } = world.server;
    const sync = () => syncDatasource(services, world.ids.source);
    database.exec(
      "CREATE TABLE summary (region TEXT,units INTEGER);INSERT INTO summary VALUES ('North',2)",
    );
    await sync();
    const base = { ...world.table("summary"), stages: [{}] };
    const create = async (name: string, query: typeof base) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name, query, collectionId: world.ids.shared },
        })
      ).id;
    const id = await create("Orders", base);
    const sources = [
      id,
      await create("Explicit", { ...base, stages: [{ fields: [col("region"), col("units")] }] }),
      await create("Nested", { ...base, source: { type: "question", questionId: id } }),
      await create("Joined", {
        ...base,
        stages: [
          {
            joins: [
              {
                alias: "second",
                source: base.source,
                strategy: "left",
                on: call("=", [col("region"), col("region", { join: "second" })]),
              },
            ],
          },
        ],
      }),
    ];
    const links = await Promise.all(sources.map((id) => makeLink(admin, { kind: "question", id })));
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Filtered", collectionId: world.ids.shared },
    });
    const params = { id: board.id };
    const doc = documentOf(await admin.ok(dashboardRoutes.get, { params }));
    const cardId = newId();
    await admin.ok(dashboardRoutes.save, {
      params,
      body: {
        ...doc,
        parameters: [
          {
            id: "region",
            name: "Region",
            slug: "region",
            type: "text",
            values: { source: "targets" },
          },
        ],
        cards: [
          {
            id: cardId,
            kind: "question",
            questionId: id,
            tabId: null,
            x: 0,
            y: 0,
            w: 10,
            h: 5,
            wiring: [
              {
                parameterId: "region",
                target: { type: "column", stage: 0, column: col("region") },
              },
            ],
          },
        ],
      },
    });
    const dashboard = await makeLink(admin, { kind: "dashboard", id: board.id });
    const stale = await admin.ok(publicLinkRoutes.preview, { body: { kind: "question", id } });
    database.exec(
      "ALTER TABLE summary ADD internal_note TEXT; UPDATE summary SET internal_note='private', region='East'",
    );
    await sync();
    const compiled: string[] = [];
    services.pipeline.hooks.add("afterCompile", (view) => {
      compiled.push(view.statement.text);
    });
    const visitor = world.server.client();
    const page = await visitor.ok(visitorRoutes.page, {}, dashboard.options);
    const values = await visitor.ok(
      visitorRoutes.values,
      { body: { publicationId: page.publicationId, filterId: "region", parameters: {} } },
      dashboard.options,
    );
    expect(values.values).toEqual([{ value: "East" }]);
    expect(
      await answer(visitor, dashboard, page.publicationId, cardId, { region: "East" }),
    ).toMatchObject({ data: [["East"], [2]] });
    for (const [i, link] of links.entries()) {
      const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
      expect(await answer(visitor, link, publicationId, publicationId)).toMatchObject({
        data: i === 3 ? [["East"], [2], ["East"], [2]] : [["East"], [2]],
      });
      expect(
        (await admin.ok(publicLinkRoutes.list, { query: link.preview.target })).links[0]?.changed,
      ).toBe(i !== 1);
    }
    expect(compiled.join(" ")).not.toContain("internal_note");
    const target = { kind: "question" as const, id };
    await admin.fails(
      publicLinkRoutes.make,
      {
        body: {
          target,
          seal: stale.seal,
          revision: stale.revision,
          label: "Other",
          lifetime: 60,
          ends: null,
        },
      },
      "conflict",
    );
    const link = links[0];
    if (!link) throw Error();
    const review = await admin.ok(publicLinkRoutes.preview, {
      body: { ...target, linkId: link.id },
    });
    expect(review.changes).toContainEqual({
      ...showing("internal_note"),
      text: expect.stringContaining("Orders"),
    });
    await admin.ok(publicLinkRoutes.publish, {
      params: { id: link.id },
      body: { target, seal: review.seal, revision: review.revision, linkRevision: 1 },
    });
    const next = await visitor.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(visitor, link, next.publicationId, next.publicationId)).toMatchObject({
      data: [["East"], [2], ["private"]],
    });
    database.exec("ALTER TABLE summary DROP COLUMN units");
    await sync();
    expect(await answer(visitor, link, next.publicationId, next.publicationId)).toMatchObject({
      data: [["East"], ["private"]],
    });
    const named = links[1];
    if (!named) throw Error();
    const direct = await visitor.ok(visitorRoutes.page, {}, named.options);
    expect(await answer(visitor, named, direct.publicationId, direct.publicationId)).toBe(
      "This question cannot be shown.",
    );
  });

  it("asks for review of an address with no confirmed outputs in both lists and reopens only after publication", async () => {
    const { admin } = world.clients;
    const query = world.native("select orders from daily");
    const { id } = await admin.ok(questionRoutes.create, {
      body: { collectionId: world.ids.shared, name: "Legacy", query },
    });
    const target = { kind: "question" as const, id };
    const link = await makeLink(admin, target);
    await world.server.services.db
      .update(publicLinks)
      .set({
        copy: sql`jsonb_set(${publicLinks.copy}-'inputs'-'outputs'-'remembered','{version}','1')`,
      })
      .where(eq(publicLinks.id, link.id));
    await world.server.start();
    const warnings = world.server.logs.lines.filter((line) =>
      String(line.msg).includes("public links"),
    );
    expect(warnings).toEqual([expect.objectContaining({ level: "warn", count: 1 })]);
    expect(JSON.stringify(warnings)).not.toContain("Legacy");
    const visitor = world.server.client();
    await visitor.fails(visitorRoutes.page, {}, "not-found", link.options);
    for (const query of [target, {}]) {
      const list = await admin.ok(publicLinkRoutes.list, { query });
      expect(list.links.find((item) => item.id === link.id)).toMatchObject({
        needsReview: true,
        changed: true,
      });
    }
    const review = await admin.ok(publicLinkRoutes.preview, {
      body: { ...target, linkId: link.id },
    });
    expect(review.changes).toContainEqual(showing("orders"));
    await admin.ok(publicLinkRoutes.publish, {
      params: { id: link.id },
      body: { target, seal: review.seal, revision: review.revision, linkRevision: 1 },
    });
    const page = await visitor.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(visitor, link, page.publicationId, page.publicationId)).toMatchObject({
      data: [[120, 180]],
    });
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

  it("refuses a published report when an edit retires its source name", async () => {
    const { params, run, revision, guest } = await publish(true);
    await world.clients.admin.ok(questionRoutes.update, {
      params,
      body: { revision, query: world.native("select 0 as private_value") },
    });
    await run();
    expect(await guest()).toBe("This question cannot be shown.");
  });

  it.each(["edited", "trashed", "deleted"])(
    "keeps the published SQL when the source question is %s",
    async (action) => {
      const { admin } = world.clients;
      const { params, run, revision, guest, changed } = await publish(true);
      if (action === "edited") {
        await admin.ok(questionRoutes.update, {
          params,
          body: { revision, query: world.native("select 0 as orders") },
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
