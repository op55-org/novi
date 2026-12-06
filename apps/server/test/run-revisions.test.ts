import { dashboardRoutes, questionRoutes, runRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";

/**
 * A card's question says which revision of it the dashboard shows, and a
 * run of a saved question, on its page or as a card, says which revision
 * of it ran: so an answer can be told from one for the revision before.
 */

describe("the revision a run answers for", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await buildSampleWorld();
  }, 120_000);
  afterAll(() => world?.stop());

  const revisionOf = async (id: string) =>
    (await world.clients.admin.ok(questionRoutes.get, { params: { id } })).revision;

  it("is on a card's question, and moves with the question", async () => {
    const id = world.ids.questions.byStatus;
    const read = async () => {
      const dashboard = await world.clients.analyst.ok(dashboardRoutes.get, {
        params: { id: world.ids.dashboard },
      });
      const card = dashboard.cards.find(
        (each) => each.kind === "question" && each.id === world.ids.cards.byStatus,
      );
      return card?.kind === "question" && card.question.available ? card.question.revision : null;
    };
    expect(await read()).toBe(await revisionOf(id));
    const revision = await revisionOf(id);
    await world.clients.admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision, description: "Changed under the card" },
    });
    expect(await read()).toBe(revision + 1);
  });

  it("is on a saved question's answer, alone and as a card, and not on a composed query's", async () => {
    const id = world.ids.questions.byStatus;
    const revision = await revisionOf(id);
    const alone = await runEvents(world.clients.analyst, runRoutes.question, {
      params: { id },
      body: {},
    });
    expect(alone.find((event) => event.type === "result")).toMatchObject({ revision });

    const cards = await runEvents(world.clients.analyst, runRoutes.dashboard, {
      params: { id: world.ids.dashboard },
      body: { cardIds: [world.ids.cards.byStatus] },
    });
    expect(cards.find((event) => event.type === "result")).toMatchObject({
      key: world.ids.cards.byStatus,
      revision,
    });

    const composed = await runEvents(world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.table("orders") },
    });
    const result = composed.find((event) => event.type === "result");
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("revision");
  });
});
