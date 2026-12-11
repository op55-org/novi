import {
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  groupRoutes,
  newId,
  type Parameter,
  permissionRoutes,
  type Query,
  questionRoutes,
  type RunEvent,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authorizeWire } from "../src/access/query-access.ts";
import { tables } from "../src/db/schema.ts";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";

// After the first wire is judged, `hook.after` runs once: what happens between two cards' judgments.
const hook = vi.hoisted(() => ({ after: null as null | (() => Promise<void>) }));
vi.mock("../src/access/query-access.ts", async (importOriginal) => {
  const module = await importOriginal<typeof import("../src/access/query-access.ts")>();
  return {
    ...module,
    authorizeWire: vi.fn(async (...args: Parameters<typeof module.authorizeWire>) => {
      const answer = await module.authorizeWire(...args);
      const after = hook.after;
      hook.after = null;
      if (after) await after();
      return answer;
    }),
  };
});
const judged = vi.mocked(authorizeWire);

/**
 * A wire is judged on the query it is judged for: two cards of one saved
 * question in one run of a draft, the question changed between them, are
 * judged each on the query it read. OrdersOnly may query orders and, here,
 * see customers: a wire on the question by status alone is theirs to
 * make; on the question that also reads customers it is not.
 */
describe("two cards of one question that changes between them", () => {
  let world: SampleWorld;
  const status: Parameter = { id: "status", name: "Status", slug: "status", type: "text" };
  const wire = {
    parameterId: "status",
    target: { type: "column" as const, stage: 0, column: col("status") },
  };

  beforeAll(async () => {
    // One card at a time, so the second is judged after the first.
    world = await buildSampleWorld({ runLimits: { perUser: 1 } });
    const admin = world.clients.admin;
    const { groups } = await admin.ok(groupRoutes.list, {});
    const ordersOnly = groups.find((group) => group.name === "OrdersOnly")?.id ?? "";
    const [customers] = await world.server.services.db
      .select({ id: tables.id })
      .from(tables)
      .where(eq(tables.name, "customers"));
    if (!customers) throw new Error("The sample has no customers table.");
    const data = await admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: world.ids.source },
      body: {
        revision: data.revision,
        grants: [
          ...data.grants,
          {
            groupId: ordersOnly,
            datasourceId: world.ids.source,
            scope: { kind: "table", tableId: customers.id },
            level: "view",
          },
        ],
      },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  const byStatus = (): Query => ({
    ...world.table("orders"),
    stages: [
      {
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  });
  const withCountry = (): Query => ({
    ...world.table("orders"),
    stages: [
      {
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "country", expr: col("country", { via: ["customer_id"] }) },
        ],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  });

  const outcome = (events: RunEvent[], key: string) => {
    const error = events.find((event) => event.type === "error" && event.key === key);
    if (error?.type === "error") return { error: error.error };
    return events.some((event) => event.type === "result" && event.key === key) ? "result" : "none";
  };

  it("judges the second on the query it read", async () => {
    const admin = world.clients.admin;
    const who = world.clients.ordersOnly;
    const { collections } = await who.ok(collectionRoutes.tree, {});
    const theirs = collections.find((collection) => collection.personalOwnerId !== null)?.id ?? "";
    const question = await admin.ok(questionRoutes.create, {
      body: { name: "Orders by status", collectionId: world.ids.shared, query: byStatus() },
    });
    const dashboard = await admin.ok(dashboardRoutes.create, {
      body: { name: "Two cards", collectionId: theirs },
    });
    // Both reads of each version are theirs to see: the second reads customers, which they see.
    await who.ok(questionRoutes.get, { params: { id: question.id } });

    const [first, second] = [newId(), newId()];
    const cards = [first, second].map((id) => ({ id, questionId: question.id, wiring: [wire] }));
    judged.mockClear();
    hook.after = async () => {
      await admin.ok(questionRoutes.update, {
        params: { id: question.id },
        body: { revision: question.revision, query: withCountry() },
      });
    };
    const events = await runEvents(who, runRoutes.dashboard, {
      params: { id: dashboard.id },
      body: { cardIds: [first, second], draft: { parameters: [status], cards } },
    });
    expect(hook.after).toBeNull();
    expect(outcome(events, first)).toBe("result");
    expect(outcome(events, second)).toEqual({
      error: expect.objectContaining({ code: "forbidden", details: { parameterId: "status" } }),
    });
    expect(judged).toHaveBeenCalledTimes(2);
  });
});
