import {
  type ContentLevel,
  collectionRoutes,
  type ErrorCode,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  ROOT_COLLECTION_ID,
  userRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What an invitation gives on the shared root collection: Everyone's level
 * there, the level a person invited has before they are in any group, as
 * the access module decides it. Administrators, who invite, are told;
 * anyone else is refused, signed in or not.
 */

let world: World;

beforeAll(async () => {
  world = await buildWorld();
}, 120_000);
afterAll(() => world.server.stop());

/** Sets Everyone's grant on the root, keeping every other grant. */
async function everyoneOnRoot(level: ContentLevel | "no grant") {
  const held = await world.admin.ok(permissionRoutes.content, {});
  const others = held.grants.filter(
    (grant) => !(grant.groupId === EVERYONE_GROUP_ID && grant.collectionId === ROOT_COLLECTION_ID),
  );
  await world.admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: held.revision,
      grants: [
        ...others.map(({ groupId, collectionId, level }) => ({ groupId, collectionId, level })),
        ...(level === "no grant"
          ? []
          : [{ groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level }]),
      ],
    },
  });
}

type Who = "admin" | "analyst" | "viewer" | "nobody";
const client = (who: Who): TestClient => (who === "nobody" ? world.server.client() : world[who]);

describe("what an invitation gives", () => {
  it.each<[Who, ContentLevel | "no grant", ContentLevel | ErrorCode]>([
    // Administrators are told Everyone's level, whatever it is.
    ["admin", "edit", "edit"],
    ["admin", "view", "view"],
    ["admin", "none", "none"],
    ["admin", "no grant", "none"],
    // Anyone else is refused: what the permissions page would not show them.
    ["analyst", "edit", "forbidden"],
    ["viewer", "edit", "forbidden"],
    ["analyst", "view", "forbidden"],
    ["nobody", "edit", "unauthenticated"],
  ])("%s, where Everyone's grant on the root is %s: %s", async (who, level, expected) => {
    await everyoneOnRoot(level);
    if (expected === "edit" || expected === "view" || expected === "none") {
      const answer = await client(who).ok(userRoutes.invitationAccess, {});
      expect(answer).toEqual({
        collection: { id: ROOT_COLLECTION_ID, name: expect.any(String) },
        level: expected,
      });
    } else {
      await client(who).fails(userRoutes.invitationAccess, {}, expected);
    }
  });

  it("is what the person invited can then do in the root, before they are in a group", async () => {
    await everyoneOnRoot("view");
    const told = await world.admin.ok(userRoutes.invitationAccess, {});
    const invited = await world.server.addUser(world.admin, {
      email: "new@example.com",
      name: "Nia New",
    });
    const root = await invited.ok(collectionRoutes.get, { params: { id: ROOT_COLLECTION_ID } });
    expect(told.level).toBe("view");
    expect(root.actions.edit).toBe(false);
    await everyoneOnRoot("edit");
    expect((await world.admin.ok(userRoutes.invitationAccess, {})).level).toBe("edit");
    const again = await invited.ok(collectionRoutes.get, { params: { id: ROOT_COLLECTION_ID } });
    expect(again.actions.edit).toBe(true);
  });
});
