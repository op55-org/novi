import { dashboardRoutes, newId, runRoutes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";

let w: SampleWorld;
let collectionId: string;
beforeAll(async () => {
  w = await buildSampleWorld();
  collectionId = (await w.clients.analyst.me()).user.personalCollectionId;
});
afterAll(async () => await w?.stop());
it("server rejects duplicate card IDs on create", async () => {
  const card = {
    id: newId(),
    kind: "text" as const,
    text: "Hours",
    tabId: null,
    x: 0,
    y: 0,
    w: 8,
    h: 4,
  };
  const body = {
    collectionId,
    name: "Shop",
    description: null,
    parameters: [],
    tabs: [],
    cards: [card, { ...card, y: 4 }],
  };
  const response = await w.clients.analyst.call(dashboardRoutes.create, { body });
  expect(response.status).toBe(400);
  expect(response.body).toMatchObject({
    error: { code: "invalid-request", message: "Two cards have the same id." },
  });
});
it("server rejects duplicate card IDs across the preview draft", async () => {
  const card = { id: newId(), questionId: w.ids.questions.byStatus, wiring: [] };
  const body = { cardIds: [card.id], draft: { parameters: [], cards: [card, card] } };
  const events = await runEvents(w.clients.analyst, runRoutes.newDashboard, {
    params: { id: collectionId },
    body,
  });
  expect(events.filter((event) => event.type === "error")).toMatchObject([
    { type: "error", error: { code: "invalid-request", message: "Two cards have the same id." } },
  ]);
  expect(events.some((event) => event.type === "result")).toBe(false);
});
it("server rejects overlong description on first save", async () => {
  const body = {
    collectionId,
    name: "Shop",
    description: "d".repeat(10001),
    parameters: [],
    tabs: [],
    cards: [],
    draftId: newId(),
  };
  const response = await w.clients.analyst.call(dashboardRoutes.create, { body });
  expect(response.status).toBe(400);
});
it("names the place a first save was refused for, and nothing else of it", async () => {
  const body = {
    name: "Shop",
    description: null,
    parameters: [],
    tabs: [],
    cards: [],
    draftId: newId(),
  };
  const missing = newId();
  const refused = await w.clients.analyst.call(dashboardRoutes.create, {
    body: { ...body, collectionId: missing },
  });
  expect(refused.status).toBe(404);
  expect(refused.body).toMatchObject({
    error: { code: "not-found", details: { collectionId: missing } },
  });
});
