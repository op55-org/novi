import {
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  type Fingerprint,
  groupRoutes,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataSources, fields, tables } from "../src/db/schema.ts";
import { sampleWorld } from "./support/sample-copies.ts";
import type { SampleWorld } from "./support/sample-world.ts";

/**
 * Value lists for filter widgets: their own time and row limits, the
 * profile that answers them without a run, the other filters they follow,
 * and what they say when part of them could not be listed.
 */

type Row = Record<string, string | number | null>;

describe("value lists", () => {
  let world: SampleWorld;
  /** The statements value lists sent to the data source, in order. */
  const statements: string[] = [];
  beforeAll(async () => {
    world = await sampleWorld();
    world.server.services.pipeline.hooks.add("afterCompile", (view) => {
      if (view.kind === "field-values" || view.kind === "parameter-values") {
        statements.push(view.statement.text);
      }
      return undefined;
    });
  });
  afterAll(() => world?.stop());

  const sql = (text: string, ...params: (string | number)[]) =>
    world.sample.prepare(text).all(...params) as Row[];
  const field = (name: string) => world.ids.fields[name] as string;

  /** Saves a dashboard of `cards` over `parameters` in Shared; returns its id. */
  const dashboardOf = async (
    parameters: unknown[],
    cards: { questionId: string; wiring: unknown[] }[],
  ) => {
    const created = await world.clients.admin.ok(dashboardRoutes.create, {
      body: { name: "Values", collectionId: world.ids.shared },
    });
    await world.clients.admin.ok(dashboardRoutes.save, {
      params: { id: created.id },
      body: {
        revision: created.revision,
        name: "Values",
        description: null,
        parameters: parameters as never,
        tabs: [],
        cards: cards.map((card, index) => ({
          id: newId(),
          tabId: null,
          kind: "question" as const,
          questionId: card.questionId,
          x: index * 4,
          y: 0,
          w: 4,
          h: 4,
          wiring: card.wiring as never,
        })),
      },
    });
    return created.id;
  };
  const save = async (name: string, query: Query) =>
    (
      await world.clients.admin.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query },
      })
    ).id;
  const statusParameter = {
    id: "status",
    name: "Status",
    slug: "status",
    type: "text",
    values: { source: "targets" },
  };
  const statusWire = {
    parameterId: "status",
    target: { type: "column", stage: 0, column: col("status") },
  };

  it("are a statement the engine can stop early: a limit, and no order", async () => {
    statements.length = 0;
    const listed = await world.clients.builder.ok(runRoutes.fieldValues, {
      params: { id: field("orders.status") },
      query: { limit: 2 },
    });
    expect(listed).toMatchObject({ truncated: true, timedOut: false, someFailed: false });
    expect(listed.values).toHaveLength(2);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/LIMIT/i);
    expect(statements[0]).not.toMatch(/ORDER BY/i);
    // Distinct values, which an engine may stop reading at once it has enough.
    expect(statements[0]).toMatch(/^SELECT DISTINCT /);
    expect(statements[0]).not.toMatch(/GROUP BY/i);
  });

  it("are sorted on the server when complete", async () => {
    const listed = await world.clients.builder.ok(runRoutes.fieldValues, {
      params: { id: field("orders.status") },
      query: {},
    });
    expect(listed).toEqual({
      values: sql("SELECT DISTINCT status FROM orders ORDER BY status").map((row) => ({
        value: row.status,
      })),
      truncated: false,
      timedOut: false,
      someFailed: false,
    });
  });

  it("come from a complete profile, with no run, for someone the table's rows are not limited for", async () => {
    const where = and(
      eq(fields.tableId, tables.id),
      eq(tables.datasourceId, world.ids.source),
      eq(tables.name, "customers"),
      eq(fields.name, "country"),
    );
    const [row] = await world.server.services.db
      .select({ id: fields.id, fingerprint: fields.fingerprint })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(where);
    if (!row) throw new Error("The sample has no customers.country.");
    // A profile that lists values the table does not have, so an answer from it shows.
    const profile: Fingerprint = {
      distinctCount: 3,
      nullShare: 0,
      min: null,
      max: null,
      sampledAt: "2026-01-01T00:00:00.000Z",
      sampleRows: 3,
      complete: true,
      values: ["Atlantis", "Avalon", "Lemuria"],
    };
    await world.server.services.db
      .update(fields)
      .set({ fingerprint: profile })
      .where(eq(fields.id, row.id));
    try {
      statements.length = 0;
      const builder = await world.clients.builder.ok(runRoutes.fieldValues, {
        params: { id: row.id },
        query: { search: "a" },
      });
      expect(builder).toEqual({
        values: [{ value: "Atlantis" }, { value: "Avalon" }, { value: "Lemuria" }],
        truncated: false,
        timedOut: false,
        someFailed: false,
        // Read when the profile was: values added since are not among them.
        readAt: profile.sampledAt,
      });
      const searched = await world.clients.builder.ok(runRoutes.fieldValues, {
        params: { id: row.id },
        query: { search: "AV", limit: 1 },
      });
      expect(searched.values).toEqual([{ value: "Avalon" }]);
      expect(statements).toEqual([]);
      // Their rows are limited: the profile describes rows they may not see, so the list is run.
      const regional = await world.clients.regional.ok(runRoutes.fieldValues, {
        params: { id: row.id },
        query: {},
      });
      expect(regional.values).toEqual([{ value: world.country }]);
      expect(regional.readAt).toBeUndefined();
      expect(statements).toHaveLength(1);
      // Asked afresh, it is the table's list, read now.
      const fresh = await world.clients.builder.ok(runRoutes.fieldValues, {
        params: { id: row.id },
        query: { fresh: "true" },
      });
      expect(fresh.values).toContainEqual({ value: world.country });
      expect(fresh.values).not.toContainEqual({ value: "Atlantis" });
      expect(fresh.readAt).toBeUndefined();
    } finally {
      await world.server.services.db
        .update(fields)
        .set({ fingerprint: row.fingerprint })
        .where(eq(fields.id, row.id));
    }
  });

  it("say when they were read where a kept result answered, and are read again when asked afresh", async () => {
    const lifetime = (cacheTtlSeconds: number | null) =>
      world.server.services.db
        .update(dataSources)
        .set({ cacheTtlSeconds })
        .where(eq(dataSources.id, world.ids.source));
    const dashboard = await dashboardOf(
      [statusParameter],
      [{ questionId: world.ids.questions.plainOrders, wiring: [statusWire] }],
    );
    const ask = (fresh?: boolean) =>
      world.clients.viewer.ok(runRoutes.parameterValues, {
        params: { id: dashboard, parameterId: "status" },
        body: fresh === undefined ? {} : { fresh },
      });
    await lifetime(300);
    try {
      const first = await ask();
      const readAt = world.server.clock.now().toISOString();
      world.server.clock.advance(60_000);
      const kept = await ask();
      expect(first.readAt).toBeUndefined();
      expect(kept).toEqual({ ...first, readAt });
      expect(await ask(true)).toEqual(first);
    } finally {
      await lifetime(null);
    }
  });

  it("of a dashboard filter are those the other filters leave, apart from its own value", async () => {
    const orders = world.ids.questions.plainOrders;
    const dashboard = await dashboardOf(
      [statusParameter, { id: "order", name: "Order", slug: "order", type: "number" }],
      [
        {
          questionId: orders,
          wiring: [
            statusWire,
            { parameterId: "order", target: { type: "column", stage: 0, column: col("id") } },
          ],
        },
      ],
    );
    const [first] = sql("SELECT status FROM orders WHERE id = 1");
    const listed = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: dashboard, parameterId: "status" },
      body: { parameters: { order: 1, status: "not a status" } },
    });
    expect(listed.values).toEqual([{ value: first?.status }]);
    const all = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: dashboard, parameterId: "status" },
      body: {},
    });
    expect(all.values.length).toBeGreaterThan(1);
    const unknown = await world.clients.viewer.call(runRoutes.parameterValues, {
      params: { id: dashboard, parameterId: "status" },
      body: { parameters: { nothing: 1 } },
    });
    expect(unknown).toMatchObject({ status: 400 });
  });

  it("of a filter wired to a SQL question's field filter are that field's values", async () => {
    const native = await save("Orders of a status in SQL", {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: world.ids.source,
      text: "SELECT count(*) AS orders FROM orders WHERE {{status}}",
      tags: [
        {
          name: "status",
          kind: "field-filter",
          type: "text",
          field: { schema: null, table: "orders", column: "status" },
        },
      ],
    });
    const dashboard = await dashboardOf(
      [statusParameter],
      [
        {
          questionId: native,
          wiring: [{ parameterId: "status", target: { type: "tag", name: "status" } }],
        },
      ],
    );
    const listed = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: dashboard, parameterId: "status" },
      body: {},
    });
    expect(listed.values).toEqual(
      sql("SELECT DISTINCT status FROM orders ORDER BY status").map((row) => ({
        value: row.status,
      })),
    );
  });

  it("say when part of a dashboard filter's values could not be listed, and only of cards one may see", async () => {
    const statuses = await save("Statuses, then counted", {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
        {},
      ],
    });
    const dashboard = await dashboardOf(
      [statusParameter],
      [
        { questionId: world.ids.questions.plainOrders, wiring: [statusWire] },
        {
          questionId: statuses,
          wiring: [
            { parameterId: "status", target: { type: "column", stage: 1, column: col("status") } },
          ],
        },
      ],
    );
    // The second card's question changes: its filter's column is gone.
    const current = await world.clients.admin.ok(questionRoutes.get, { params: { id: statuses } });
    await world.clients.admin.ok(questionRoutes.update, {
      params: { id: statuses },
      body: {
        revision: current.revision,
        query: {
          ...world.table("orders"),
          stages: [
            {
              breakouts: [{ name: "customer_id", expr: col("customer_id") }],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
            {},
          ],
        },
      },
    });
    const listed = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: dashboard, parameterId: "status" },
      body: {},
    });
    expect(listed).toMatchObject({ someFailed: true, truncated: false });
    expect(listed.values).toEqual(
      sql("SELECT DISTINCT status FROM orders ORDER BY status").map((row) => ({
        value: row.status,
      })),
    );
    // A card one may not see adds nothing and says nothing.
    const shop = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: world.ids.dashboard, parameterId: "status" },
      body: {},
    });
    expect(shop.someFailed).toBe(false);
  });

  /**
   * A filter lists what it says it lists, and nothing else: whoever asks,
   * a free-form input lists nothing, a list of its own lists that list,
   * and only a filter that lists its columns' values runs anything, for
   * those who may see the card.
   *
   * | Filter | Viewer, builder | Someone who may not see the card |
   * | --- | --- | --- |
   * | free-form input | nothing, no statement | nothing, no statement |
   * | its own list | the list, no statement | the list, no statement |
   * | the columns' values | the column's values | nothing, no statement |
   *
   * Each over a column of the card's table and one through a key.
   */
  describe("of a dashboard filter, by what the filter lists", () => {
    const columns = {
      "of the card's table": {
        column: col("status"),
        values: () => sql("SELECT DISTINCT status AS value FROM orders ORDER BY status"),
      },
      "through a key": {
        column: col("country", { via: ["customer_id"] }),
        values: () =>
          sql(
            "SELECT DISTINCT c.country AS value FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY c.country",
          ),
      },
    } as const;
    const lists = {
      "a free-form input": undefined,
      "its own list": { source: "list", options: [{ value: "Kept", label: "Its own" }] },
      "the columns' values": { source: "targets" },
    } as const;
    type Column = keyof typeof columns;
    type Listing = keyof typeof lists;
    const id = (column: Column, listing: Listing) =>
      `${Object.keys(columns).indexOf(column)}-${Object.keys(lists).indexOf(listing)}`;
    let dashboard: string;

    beforeAll(async () => {
      const parameters = [];
      const wiring = [];
      for (const [column, { column: expr }] of Object.entries(columns)) {
        for (const [listing, values] of Object.entries(lists)) {
          const parameterId = id(column as Column, listing as Listing);
          parameters.push({
            id: parameterId,
            name: parameterId,
            slug: parameterId,
            type: "text",
            ...(values === undefined ? {} : { values }),
          });
          wiring.push({ parameterId, target: { type: "column", stage: 0, column: expr } });
        }
      }
      // The card's question is in a collection Viewers and Builders may see and OrdersOnly may
      // not; the dashboard is in Shared, which all three may see.
      const admin = world.clients.admin;
      const cards = await admin.ok(collectionRoutes.create, {
        body: { name: "Cards", parentId: ROOT_COLLECTION_ID },
      });
      const { groups } = await admin.ok(groupRoutes.list, {});
      const content = await admin.ok(permissionRoutes.content, {});
      await admin.ok(permissionRoutes.replaceContent, {
        body: {
          revision: content.revision,
          grants: [
            ...content.grants,
            ...groups
              .filter((group) => group.name === "Viewers" || group.name === "Builders")
              .map((group) => ({
                groupId: group.id,
                collectionId: cards.id,
                level: "view" as const,
              })),
          ],
        },
      });
      const question = await admin.ok(questionRoutes.create, {
        body: { name: "Orders, for values", collectionId: cards.id, query: world.table("orders") },
      });
      dashboard = await dashboardOf(parameters, [{ questionId: question.id, wiring }]);
    });

    const people = [
      ["viewer", true],
      ["builder", true],
      ["ordersOnly", false],
    ] as const;
    const cases = people.flatMap(([person, seesCard]) =>
      (Object.keys(columns) as Column[]).flatMap((column) =>
        (Object.keys(lists) as Listing[]).map(
          (listing) => [person, seesCard, column, listing] as const,
        ),
      ),
    );

    it.each(cases)(
      "by the %s (sees the card: %s), a column %s, %s",
      async (person, seesCard, column, listing) => {
        statements.length = 0;
        const listed = await world.clients[person].ok(runRoutes.parameterValues, {
          params: { id: dashboard, parameterId: id(column, listing) },
          body: {},
        });
        const expected =
          listing === "its own list"
            ? [{ value: "Kept", label: "Its own" }]
            : listing === "the columns' values" && seesCard
              ? columns[column].values()
              : [];
        expect(listed).toEqual({
          values: expected,
          truncated: false,
          timedOut: false,
          someFailed: false,
        });
        if (listing !== "the columns' values" || !seesCard) expect(statements).toEqual([]);
      },
    );
  });
});

describe("a value list out of time", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld({ runLimits: { valuesTimeoutMs: 1 } });
  });
  afterAll(() => world?.stop());

  it("is incomplete, not an error, and the widget becomes a search", async () => {
    const listed = await world.clients.builder.ok(runRoutes.fieldValues, {
      params: { id: world.ids.fields["orders.status"] as string },
      query: {},
    });
    expect(listed).toEqual({ values: [], truncated: true, timedOut: true, someFailed: false });
    const filter = await world.clients.viewer.ok(runRoutes.parameterValues, {
      params: { id: world.ids.dashboard, parameterId: "status" },
      body: {},
    });
    expect(filter).toMatchObject({ truncated: true, timedOut: true });
  });
});
