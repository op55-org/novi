import {
  AUTO_VISUALIZATION,
  col,
  collectionRoutes,
  dashboardRoutes,
  draftDashboardOutput,
  draftRoutes,
  newId,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  auditEvents,
  dashboardCards,
  dashboards,
  dashboardTabs,
  questions,
  revisions,
} from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { buildWorld, type World } from "./support/world.ts";

// Change the destination after preparation, before the save takes the tree lock.
const stage = vi.hoisted(() => ({ beforeTransaction: null as null | (() => Promise<void>) }));
vi.mock("../src/db/transactions.ts", async (original) => {
  const real = await original<typeof import("../src/db/transactions.ts")>();
  return {
    ...real,
    treeChange: async (...args: Parameters<typeof real.treeChange>) => {
      const run = stage.beforeTransaction;
      stage.beforeTransaction = null;
      if (run) await run();
      return real.treeChange(...args);
    },
  };
});
for (const engine of hasPostgres ? ["pglite", "postgres"] : ["pglite"]) {
  describe(engine, () => {
    let world: World;
    let database: FreshDatabase | undefined;
    let agent: Awaited<ReturnType<typeof connect>>;
    let collectionId: string;
    beforeAll(async () => {
      if (engine === "postgres") database = await freshDatabase();
      world = await buildWorld(database ? { database: await database.open({ poolSize: 8 }) } : {});
      await turnOnAgents(world.admin);
      collectionId = (await world.analyst.me()).user.personalCollectionId;
      agent = await connect(
        world.server,
        (await makeToken(world.analyst, ["data:read", "drafts:write"])).secret,
      );
    });
    afterAll(async () => {
      await agent?.close();
      await world?.server.stop();
      await database?.drop();
    });
    const snapshot = async () => {
      const db = world.server.services.db;
      return {
        questions: (await db.select({ id: questions.id }).from(questions)).length,
        dashboards: (await db.select({ id: dashboards.id }).from(dashboards)).length,
        cards: (await db.select({ id: dashboardCards.id }).from(dashboardCards)).length,
        tabs: (await db.select({ id: dashboardTabs.id }).from(dashboardTabs)).length,
        revisions: (await db.select({ id: revisions.id }).from(revisions)).length,
        events: (await db.select({ action: auditEvents.action }).from(auditEvents)).filter((a) =>
          /^(question|dashboard)\./.test(a.action),
        ).length,
      };
    };
    const open = async (name: string) => {
      const result = await agent.callTool({
        name: "draft_dashboard",
        arguments: { name, cards: [] },
      });
      const draftId = draftDashboardOutput.parse(structured(result)).draft.id;
      await world.analyst.ok(draftRoutes.get, { params: { id: draftId } });
      const tabId = newId();
      const questionId = newId();
      return {
        name,
        description: null,
        collectionId,
        draftId,
        tabs: [{ id: tabId, name: "Regions" }],
        parameters: [
          {
            id: "region",
            slug: "region",
            type: "text" as const,
            name: "Region",
            default: "EMEA",
            values: { source: "targets" as const },
          },
        ],
        questions: [
          {
            id: questionId,
            name: "Orders",
            query: world.orders(),
            description: null,
            visualization: AUTO_VISUALIZATION,
          },
        ],
        cards: [
          {
            id: newId(),
            tabId,
            x: 0,
            y: 0,
            w: 6,
            h: 4,
            kind: "question" as const,
            questionId,
            wiring: [
              {
                parameterId: "region",
                target: { type: "column" as const, stage: 0, column: col("region") },
              },
            ],
          },
        ],
      };
    };
    it.each(["move", "trash"])(
      "a %s of the destination between checks leaves the whole first save to retry",
      async (change) => {
        const { analyst, admin, ids } = world;
        const folder = await analyst.ok(collectionRoutes.create, {
          body: { name: "Quarter", parentId: ids.shared },
        });
        const body = await open("Orders by region");
        const before = await snapshot();
        const params = { id: folder.id };
        let changed = false;
        stage.beforeTransaction = async () => {
          if (change === "move") {
            // The analyst may see Finance and its descendants but may not add to them.
            await admin.ok(collectionRoutes.move, {
              params,
              body: { revision: folder.revision, parentId: ids.finance },
            });
          } else {
            await analyst.ok(collectionRoutes.trash, {
              params,
              body: { revision: folder.revision },
            });
          }
          changed = true;
        };
        const result = await analyst.call(dashboardRoutes.create, {
          body: { ...body, collectionId: folder.id },
        });
        expect(changed).toBe(true);
        expect(result).toMatchObject(
          change === "move"
            ? {
                status: 403,
                body: { error: { code: "forbidden", details: { collectionId: folder.id } } },
              }
            : {
                status: 409,
                body: {
                  error: {
                    code: "conflict",
                    message: expect.stringContaining("trash"),
                    details: { collectionId: folder.id },
                  },
                },
              },
        );
        expect(await snapshot()).toEqual(before);
        await analyst.ok(draftRoutes.get, { params: { id: body.draftId } });
        const saved = await analyst.ok(dashboardRoutes.create, { body });
        expect(saved).toMatchObject({
          collectionId,
          revision: 1,
          tabs: body.tabs,
          parameters: body.parameters,
          cards: body.cards,
          questions: [{ id: body.questions[0]?.id, revision: 1 }],
        });
      },
    );
  });
}
