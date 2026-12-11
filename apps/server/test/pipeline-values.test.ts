import {
  call,
  col,
  dashboardRoutes,
  type Fingerprint,
  newId,
  type Query,
  questionRoutes,
  runRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fields, tables } from "../src/db/schema.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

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
    world = await buildSampleWorld();
    world.server.services.pipeline.hooks.add("afterCompile", (view) => {
      if (view.kind === "field-values" || view.kind === "parameter-values") {
        statements.push(view.statement.text);
      }
      return undefined;
    });
  }, 120_000);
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
      expect(statements).toHaveLength(1);
    } finally {
      await world.server.services.db
        .update(fields)
        .set({ fingerprint: row.fingerprint })
        .where(eq(fields.id, row.id));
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
});

describe("a value list out of time", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld({ runLimits: { valuesTimeoutMs: 1 } });
  }, 120_000);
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
