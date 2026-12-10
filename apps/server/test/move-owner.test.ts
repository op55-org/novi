import { type MovePreview, questionRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A move's account says whose own items a thing is in, where they are
 * someone else's, and whether that person can open where it would go: one
 * who cannot loses it by the move, and the page says so beside it. It is
 * decided by that person's own access, and the account is answered only to
 * someone who may see the thing.
 */

let world: World;
/** In the viewer's own items (the viewer may not build questions: the administrator made it). */
let viewers: string;
/** In the analyst's own items. */
let analysts: string;

beforeAll(async () => {
  world = await buildWorld();
  viewers = (
    await world.admin.ok(questionRoutes.create, {
      body: { name: "Vic's orders", collectionId: world.ids.viewerPersonal, query: world.orders() },
    })
  ).id;
  analysts = (
    await world.analyst.ok(questionRoutes.create, {
      body: {
        name: "Ana's orders",
        collectionId: (await world.analyst.me()).user.personalCollectionId,
        query: world.orders(),
      },
    })
  ).id;
}, 120_000);
afterAll(() => world.server.stop());

const preview = (client: TestClient, id: string, to: string): Promise<MovePreview> =>
  client.ok(questionRoutes.movePreview, { params: { id }, query: { to } });

describe("whose items a moved thing is in", () => {
  it.each([
    // [who moves, whose thing, to, owner expected]
    ["the administrator", "the viewer's", "finance", { name: "Vic Viewer", canOpen: false }],
    ["the administrator", "the viewer's", "shared", { name: "Vic Viewer", canOpen: true }],
    ["the administrator", "the analyst's", "finance", { name: "Ana Analyst", canOpen: true }],
    ["the viewer", "the viewer's", "shared", null],
    ["the administrator", "a shared", "finance", null],
  ] as const)("%s moving %s question to %s", async (who, whose, to, owner) => {
    const client = who === "the administrator" ? world.admin : world.viewer;
    const id =
      whose === "the viewer's"
        ? viewers
        : whose === "the analyst's"
          ? analysts
          : world.ids.ordersQuestion;
    const account = await preview(client, id, world.ids[to]);
    expect(account.owner).toEqual(owner === null ? null : { id: expect.any(String), ...owner });
  });

  it("refuses an account of someone else's own items to someone who may not see them", async () => {
    await world.analyst.fails(
      questionRoutes.movePreview,
      { params: { id: viewers }, query: { to: world.ids.shared } },
      "not-found",
    );
  });

  it("says, in the move's own words, that someone may not make another's question private", async () => {
    // The analyst may edit Shared, but did not make the question there.
    const account = await preview(
      world.analyst,
      world.ids.ordersQuestion,
      (await world.analyst.me()).user.personalCollectionId,
    );
    expect(account).toMatchObject({
      allowed: false,
      refusal: "Only the person who made it or an administrator can make this private.",
      owner: null,
    });
  });
});
