import { ADMIN_GROUP_ID, EVERYONE_GROUP_ID, newId } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadUserSubject, loadUserSubjects } from "../src/identity/subject.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { changePerson } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/** A person as access rules take them: read in one statement, each with their own groups. */

let counted: CountedDatabase;
let world: World;

beforeAll(async () => {
  counted = await openCountedDatabase();
  world = await buildWorld({ database: counted.database });
}, 120_000);
afterAll(() => world.server.stop());

describe("a person as a subject", () => {
  it("is read in one statement, whoever else is read with them, each in their own groups", async () => {
    const { ids, server, admin } = world;
    const adminId = (await admin.me()).user.id;
    const people = [ids.analyst, ids.seller, ids.viewer, adminId, newId()];
    let read = new Map<string, unknown>();
    const cost = await counted.measure(async () => {
      read = await loadUserSubjects(server.services.db, people);
    });
    expect(cost.statements).toBe(1);
    expect([...read.keys()].sort()).toEqual(people.slice(0, 4).sort());

    const groupsOf = async (id: string) =>
      (await loadUserSubject(server.services.db, id, null))?.groupIds;
    expect(await groupsOf(ids.analyst)).toEqual(new Set([ids.analysts, EVERYONE_GROUP_ID]));
    expect(await groupsOf(ids.seller)).toEqual(new Set([ids.sales, EVERYONE_GROUP_ID]));
    // Someone in no group is in Everyone.
    expect(await groupsOf(ids.viewer)).toEqual(new Set([EVERYONE_GROUP_ID]));
    expect(await groupsOf(adminId)).toEqual(new Set([ADMIN_GROUP_ID, EVERYONE_GROUP_ID]));
  });

  it("holds their attributes and is administrator only in the Administrators group", async () => {
    const { ids, server, admin } = world;
    const adminId = (await admin.me()).user.id;
    expect(await loadUserSubject(server.services.db, ids.seller, null)).toMatchObject({
      isAdmin: false,
      attributes: { region: "EMEA" },
      sessionId: null,
    });
    expect((await loadUserSubject(server.services.db, adminId, null))?.isAdmin).toBe(true);
  });

  it("is nobody once deactivated, or when there is no such person", async () => {
    const { ids, server, admin } = world;
    await changePerson(admin, ids.viewer, { active: false });
    expect(await loadUserSubject(server.services.db, ids.viewer, null)).toBeNull();
    expect(await loadUserSubject(server.services.db, newId(), null)).toBeNull();
  });
});
