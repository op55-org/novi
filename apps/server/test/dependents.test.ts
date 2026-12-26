import { dashboardRoutes, questionRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addOwnedQuestion } from "./support/dashboards.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * How many questions are built on a question counts questions its reader
 * may not see, so it has a route of its own, answered to someone who may
 * put the question in the trash or change its query: who asks, about what,
 * and the answer, refusals included.
 */

describe("what is built on a question", () => {
  let world: World;
  /** In Shared, built on twice: once in Shared, once in Finance. */
  let base: string;
  /** In the sales team's collection, on hr's salaries, which the seller may not read. */
  let teamSalaries: string;
  /** In Finance, which the analyst may only see. */
  let inFinance: string;
  /** The own question of a dashboard in Shared, built on once. */
  let owned: string;

  beforeAll(async () => {
    world = await buildWorld();
    const { admin } = world;
    const make = async (name: string, collectionId: string, query: StructuredQuery) =>
      (await admin.ok(questionRoutes.create, { body: { name, collectionId, query } })).id;
    const on = (questionId: string): StructuredQuery => ({
      ...world.table("orders"),
      source: { type: "question", questionId },
    });
    base = await make("Base orders", world.ids.shared, world.table("orders"));
    await make("On base, shared", world.ids.shared, on(base));
    inFinance = await make("On base, in Finance", world.ids.finance, on(base));
    teamSalaries = await make("Team salaries", world.ids.salesTeam, world.table("salaries"));
    await make("On team salaries", world.ids.salesTeam, {
      ...world.table("salaries"),
      source: { type: "question", questionId: teamSalaries },
    });
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Board", collectionId: world.ids.shared },
    });
    owned = (
      await addOwnedQuestion(admin, board.id, { name: "Own orders", query: world.table("orders") })
    ).id;
    await addOwnedQuestion(admin, board.id, { name: "On the board's own", query: on(owned) });
  });
  afterAll(() => world.server.stop());

  const cases: {
    who: "admin" | "analyst" | "viewer" | "seller";
    what: "base" | "teamSalaries" | "inFinance" | "owned";
    answer: number | "forbidden" | "not-found";
  }[] = [
    { who: "admin", what: "base", answer: 2 },
    // Edit where it is and `query` on its data: may trash it and change its query.
    { who: "analyst", what: "base", answer: 2 },
    // May see it, and neither trash it nor change its query.
    { who: "viewer", what: "base", answer: "forbidden" },
    { who: "seller", what: "base", answer: "forbidden" },
    // May trash it, though not read its data.
    { who: "seller", what: "teamSalaries", answer: 1 },
    // Sees Finance only: neither.
    { who: "analyst", what: "inFinance", answer: "forbidden" },
    { who: "viewer", what: "inFinance", answer: "not-found" },
    { who: "admin", what: "inFinance", answer: 0 },
    // A dashboard's own question: whoever may edit the dashboard, which trashes it by a save.
    { who: "analyst", what: "owned", answer: 1 },
    { who: "admin", what: "owned", answer: 1 },
    { who: "viewer", what: "owned", answer: "forbidden" },
  ];

  it.each(cases)("tells $who about $what: $answer", async ({ who, what, answer }) => {
    const id = { base, teamSalaries, inFinance, owned }[what];
    const got = await world[who].call(questionRoutes.dependents, { params: { id } });
    if (typeof answer === "number") {
      expect({ status: got.status, body: got.body }).toEqual({
        status: 200,
        body: { count: answer },
      });
    } else {
      expect(got.body).toMatchObject({ error: { code: answer } });
    }
  });

  it("is no longer on a question's read, nor on a dashboard's card", async () => {
    const read = await world.viewer.ok(questionRoutes.get, { params: { id: base } });
    expect(read).not.toHaveProperty("dependents");
    const board = await world.analyst.ok(questionRoutes.get, { params: { id: owned } });
    expect(board).not.toHaveProperty("dependents");
  });
});
