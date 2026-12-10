import { collectionRoutes, dashboardRoutes, newId, questionRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentOf } from "./support/dashboards.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A dashboard moves in one request with the questions named with it, all
 * of it or nothing, and its account (what the page asks for first) says of
 * each question in someone's own items that its cards show: whose items it
 * is in, whether it is offered checked (only the mover's own are), whether
 * its owner can open the destination, and whether the move may take it.
 */

const DATABASES = hasPostgres ? (["PGlite", "PostgreSQL"] as const) : (["PGlite"] as const);

describe.each(DATABASES)("a dashboard's move, on %s", (database) => {
  let fresh: FreshDatabase | null = null;
  let world: World;
  let eve: TestClient;
  let evePersonal: string;
  let team: string;

  beforeAll(async () => {
    if (database === "PostgreSQL") fresh = await freshDatabase();
    world = await buildWorld(fresh ? { database: await fresh.open() } : {});
    eve = await world.server.addUser(world.admin, {
      email: "eve@example.com",
      name: "Eve",
      groupIds: [world.ids.analysts],
    });
    evePersonal = (await eve.me()).user.personalCollectionId;
    team = (
      await world.admin.ok(collectionRoutes.create, {
        body: { name: "Team", parentId: world.ids.shared },
      })
    ).id;
  }, 120_000);
  afterAll(async () => {
    await world.server.stop();
    await fresh?.drop();
  });

  /** A dashboard by `client` in `collectionId` with a card for each question. */
  async function board(client: TestClient, collectionId: string, questionIds: string[]) {
    const made = await client.ok(dashboardRoutes.create, { body: { name: "Board", collectionId } });
    return client.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...documentOf(made),
        cards: questionIds.map((questionId, index) => ({
          id: newId(),
          tabId: null,
          kind: "question" as const,
          questionId,
          x: (index % 4) * 6,
          y: Math.floor(index / 4) * 4,
          w: 6,
          h: 4,
          overrides: {},
          wiring: [],
        })),
      },
    });
  }
  const question = async (client: TestClient, name: string, collectionId: string) =>
    (
      await client.ok(questionRoutes.create, {
        body: { name, collectionId, query: world.orders() },
      })
    ).id;
  const placeOf = async (id: string) =>
    (await world.admin.ok(questionRoutes.get, { params: { id } })).collectionId;

  it("moves the dashboard and the questions named with it, and says of each who loses it", async () => {
    const mine = await question(eve, "Mine one", evePersonal);
    const other = await question(eve, "Mine two", evePersonal);
    const shared = await question(eve, "Shared one", world.ids.shared);
    const casey = await question(world.admin, "Casey's", world.ids.viewerPersonal);
    const dashboard = await board(eve, evePersonal, [mine, other, shared]);
    const account = await eve.ok(dashboardRoutes.movePreview, {
      params: { id: dashboard.id },
      query: { to: team },
    });
    expect(account).toMatchObject({
      allowed: true,
      refusal: null,
      destination: { id: team, theirOwn: false, audience: { kind: "everyone" } },
    });
    // The question in a shared collection is not offered: it stays where it is.
    expect(account.questions).toEqual([
      {
        id: mine,
        name: "Mine one",
        revision: 1,
        owner: { id: expect.any(String), name: "Eve" },
        offered: true,
        ownerCanOpen: true,
        allowed: true,
      },
      {
        id: other,
        name: "Mine two",
        revision: 1,
        owner: { id: expect.any(String), name: "Eve" },
        offered: true,
        ownerCanOpen: true,
        allowed: true,
      },
    ]);
    await eve.ok(dashboardRoutes.move, {
      params: { id: dashboard.id },
      body: {
        revision: dashboard.revision,
        collectionId: team,
        questions: [{ id: mine, revision: 1 }],
      },
    });
    expect(await placeOf(mine)).toBe(team);
    expect(await placeOf(other)).toBe(evePersonal);
    expect(await placeOf(shared)).toBe(world.ids.shared);

    // An administrator's account of a dashboard showing Casey's private question names her, does
    // not offer it, and says she could not open where it would go.
    const finance = await board(world.admin, world.ids.shared, [casey]);
    const theirs = await world.admin.ok(dashboardRoutes.movePreview, {
      params: { id: finance.id },
      query: { to: world.ids.finance },
    });
    expect(theirs.questions).toEqual([
      {
        id: casey,
        name: "Casey's",
        revision: 1,
        owner: { id: world.ids.viewer, name: "Vic Viewer" },
        offered: false,
        ownerCanOpen: false,
        allowed: true,
      },
    ]);
  });

  it("moves all of it or nothing", async () => {
    const one = await question(eve, "First", evePersonal);
    const two = await question(eve, "Second", evePersonal);
    const dashboard = await board(eve, evePersonal, [one, two]);
    // The second is named at a revision someone has since changed.
    await eve.ok(questionRoutes.update, {
      params: { id: two },
      body: { revision: 1, description: "changed" },
    });
    const refused = await eve.call(dashboardRoutes.move, {
      params: { id: dashboard.id },
      body: {
        revision: dashboard.revision,
        collectionId: team,
        questions: [
          { id: one, revision: 1 },
          { id: two, revision: 1 },
        ],
      },
    });
    expect(refused.status).toBe(409);
    expect(await placeOf(one)).toBe(evePersonal);
    expect(await placeOf(two)).toBe(evePersonal);
    expect(await revisionOf(world.server, "dashboard", dashboard.id)).toBe(dashboard.revision);
    // One its cards do not show is refused, and one its mover may not see answers as nothing.
    const stray = await question(eve, "Stray", evePersonal);
    expect(
      (
        await eve.call(dashboardRoutes.move, {
          params: { id: dashboard.id },
          body: {
            revision: dashboard.revision,
            collectionId: team,
            questions: [{ id: stray, revision: 1 }],
          },
        })
      ).status,
    ).toBe(400);
    expect(await placeOf(stray)).toBe(evePersonal);
    // Alone it moves; then, where it is already, only the named question moves.
    const moved = await eve.ok(dashboardRoutes.move, {
      params: { id: dashboard.id },
      body: { revision: dashboard.revision, collectionId: team },
    });
    expect(await placeOf(one)).toBe(evePersonal);
    await eve.ok(dashboardRoutes.move, {
      params: { id: dashboard.id },
      body: { revision: moved.revision, collectionId: team, questions: [{ id: one, revision: 1 }] },
    });
    expect(await placeOf(one)).toBe(team);
  });
});
