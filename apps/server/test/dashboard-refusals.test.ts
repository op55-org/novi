import {
  AUTO_VISUALIZATION,
  type CardWiring,
  col,
  collectionRoutes,
  dashboardRoutes,
  newId,
} from "@novi/core";
import { type RefusalPlace, refusedDashboardRequests } from "@novi/core/fixtures";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";

/**
 * The requests about a dashboard that Novi refuses, sent to its routes. The
 * web app's tests send the same ones to the API in memory its screens are
 * tested on (`apps/web/test/dashboards/fake-refusals.test.ts`).
 */

let world: SampleWorld;
let place: RefusalPlace;
beforeAll(async () => {
  world = await buildSampleWorld();
  const { admin, viewer } = world.clients;
  const own = async (client: typeof admin) => (await client.me()).user.personalCollectionId;
  const collectionId = await own(admin);
  const trashed = await admin.ok(collectionRoutes.create, {
    body: { name: "Old", parentId: collectionId },
  });
  await admin.ok(collectionRoutes.trash, {
    params: { id: trashed.id },
    body: { revision: trashed.revision },
  });
  const filter = { id: "status", name: "Status", slug: "status", type: "text" } as const;
  const wire: CardWiring = {
    parameterId: filter.id,
    target: { type: "column", stage: 0, column: col("status") },
  };
  const box = { tabId: null, x: 0, y: 0, w: 8, h: 4 };
  const question = { id: world.ids.questions.byStatus, query: world.table("orders") };
  const whole = {
    description: null,
    parameters: [],
    tabs: [],
    cards: [],
  };
  // The viewer's own dashboard, wired by an administrator: they may change it, and may not query.
  const wired = await admin.ok(dashboardRoutes.create, {
    body: {
      ...whole,
      name: "Wired",
      collectionId: await own(viewer),
      parameters: [filter],
      cards: [{ ...box, id: newId(), kind: "question", questionId: question.id, wiring: [wire] }],
    },
  });
  const ownedId = newId();
  const elsewhere = await admin.ok(dashboardRoutes.create, {
    body: {
      ...whole,
      name: "Elsewhere",
      collectionId,
      cards: [{ ...box, id: newId(), kind: "question", questionId: ownedId }],
      questions: [
        {
          id: ownedId,
          name: "Its own",
          description: null,
          query: question.query,
          visualization: AUTO_VISUALIZATION,
        },
      ],
    },
  });
  place = {
    collectionId,
    trashedId: trashed.id,
    dashboard: { id: wired.id, name: wired.name, cardId: wired.cards[0]?.id ?? "" },
    question,
    filter,
    wire,
    elsewhereId: elsewhere.questions[0]?.id ?? "",
  };
});
afterAll(async () => await world?.stop());

it("refuses each request of the shared table in its words, and saves nothing", async () => {
  const requests = refusedDashboardRequests(place);
  expect(requests.length).toBeGreaterThan(0);
  for (const { name, who, route, params, body, status, cardId, error } of requests) {
    const client = who === "editor" ? world.clients.admin : world.clients.viewer;
    const input = { params, body } as never;
    if (status === 200) {
      const events = await runEvents(client, route, input);
      expect(events, name).toContainEqual(
        expect.objectContaining({ type: "error", ...(cardId ? { key: cardId } : {}), error }),
      );
      expect(
        events.filter((event) => event.type === "result"),
        name,
      ).toEqual([]);
      continue;
    }
    const answer = await client.call(route, input);
    expect({ status: answer.status, body: answer.body }, name).toMatchObject({
      status,
      body: { error },
    });
  }
  const { revision } = await world.clients.admin.ok(dashboardRoutes.get, {
    params: { id: place.dashboard.id },
  });
  expect(revision).toBe(1);
});
