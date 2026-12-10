import {
  ADMIN_GROUP_ID,
  type ContentLevel,
  collectionRoutes,
  type ErrorCode,
  EVERYONE_GROUP_ID,
  newId,
  permissionRoutes,
  ROOT_COLLECTION_ID,
  userRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What an invitation gives on the shared root collection: the level a
 * person invited has there in Everyone and the groups chosen for them, as
 * the access module decides it. Administrators, who invite, are told;
 * anyone else is refused, signed in or not, and so is a group that does
 * not exist.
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

/** Groups chosen on the form, by name: Analysts may edit the root, Sales has no grant there. */
type Chosen = "Analysts" | "Sales" | "Administrators" | "Everyone" | "a group that does not exist";
const MISSING = newId();
const groupId = (name: Chosen) =>
  ({
    Analysts: world.ids.analysts,
    Sales: world.ids.sales,
    Administrators: ADMIN_GROUP_ID,
    Everyone: EVERYONE_GROUP_ID,
    "a group that does not exist": MISSING,
  })[name];

describe("what an invitation gives", () => {
  it.each<[Who, ContentLevel | "no grant", Chosen[], ContentLevel | ErrorCode]>([
    // With no group chosen, administrators are told Everyone's level, whatever it is.
    ["admin", "edit", [], "edit"],
    ["admin", "view", [], "view"],
    ["admin", "none", [], "none"],
    ["admin", "no grant", [], "none"],
    // With groups, the level in Everyone and those together, as their reads will decide it.
    ["admin", "view", ["Analysts"], "edit"],
    ["admin", "none", ["Analysts"], "edit"],
    ["admin", "no grant", ["Analysts"], "edit"],
    ["admin", "none", ["Sales"], "none"],
    ["admin", "view", ["Sales"], "view"],
    ["admin", "none", ["Sales", "Analysts"], "edit"],
    ["admin", "none", ["Administrators"], "edit"],
    ["admin", "view", ["Everyone"], "view"],
    ["admin", "view", ["Analysts", "Analysts"], "edit"],
    // A group that does not exist is refused, as the invitation refuses it.
    ["admin", "view", ["a group that does not exist"], "invalid-request"],
    ["admin", "view", ["Analysts", "a group that does not exist"], "invalid-request"],
    // Anyone else is refused, whatever is chosen: what the permissions page would not show them.
    ["analyst", "edit", [], "forbidden"],
    ["viewer", "edit", [], "forbidden"],
    ["analyst", "view", [], "forbidden"],
    ["analyst", "none", ["Analysts"], "forbidden"],
    ["viewer", "none", ["a group that does not exist"], "forbidden"],
    ["nobody", "edit", [], "unauthenticated"],
    ["nobody", "none", ["Analysts"], "unauthenticated"],
  ])(
    "%s, where Everyone's grant on the root is %s, with %j chosen: %s",
    async (who, level, chosen, expected) => {
      await everyoneOnRoot(level);
      const query = { groupIds: chosen.map(groupId) };
      if (expected === "edit" || expected === "view" || expected === "none") {
        const answer = await client(who).ok(userRoutes.invitationAccess, { query });
        expect(answer).toEqual({
          collection: { id: ROOT_COLLECTION_ID, name: expect.any(String) },
          level: expected,
        });
      } else {
        await client(who).fails(userRoutes.invitationAccess, { query }, expected);
      }
    },
  );

  it("takes one group given once in the query string as a list of one", async () => {
    await everyoneOnRoot("none");
    const answer = await world.admin.call(userRoutes.invitationAccess, {
      query: { groupIds: world.ids.analysts },
    });
    expect(answer.body).toMatchObject({ level: "edit" });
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

  it("is what a person invited into groups can then do in the root", async () => {
    await everyoneOnRoot("none");
    for (const [chosen, email] of [
      [[] as Chosen[], "none@example.com"],
      [["Sales"] as Chosen[], "sales@example.com"],
      [["Analysts"] as Chosen[], "analysts@example.com"],
    ] as const) {
      const groupIds = chosen.map(groupId);
      const told = await world.admin.ok(userRoutes.invitationAccess, { query: { groupIds } });
      const invited = await world.server.addUser(world.admin, {
        email,
        name: "Ivy Invited",
        groupIds,
      });
      const root = await invited.call(collectionRoutes.get, {
        params: { id: ROOT_COLLECTION_ID },
      });
      const could =
        root.status !== 200
          ? "none"
          : (root.body as { actions: { edit: boolean } }).actions.edit
            ? "edit"
            : "view";
      expect({ chosen, could }).toEqual({ chosen, could: told.level });
    }
  });
});
