import {
  collectionRoutes,
  dashboardRoutes,
  nameSortKey,
  permissionRoutes,
  searchRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentOf } from "./support/dashboards.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Two ways a reviewer read names a person may not see from where a part of
 * a list stopped, when a part stopped after a thousand candidates the
 * person could not see: a probe of the person's own, renamed again and
 * again, was listed or not as it sorted before or after the thousand and
 * first hidden name. A part now holds the next things its reader may see,
 * so the probe is listed whatever its name, and the attack learns nothing.
 */

const DATABASES = hasPostgres ? (["PGlite", "PostgreSQL"] as const) : (["PGlite"] as const);

/** Runs the reviewer's search for a hidden name, letter by letter, with `listed` as its oracle. */
async function attack(listed: (name: string) => Promise<boolean>, length: number) {
  const alphabet = " abcdefghijklmnopqrstuvwxyz";
  const answers = new Set<boolean>();
  let found = "";
  for (let position = 0; position < length; position++) {
    let low = 0;
    let high = alphabet.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const answer = await listed(`${found}${alphabet[middle]}~`);
      answers.add(answer);
      if (answer) low = middle + 1;
      else high = middle;
    }
    found += alphabet[low];
  }
  return { found, answers };
}

describe.each(DATABASES)("a part that stopped where hidden names are, on %s", (database) => {
  let fresh: FreshDatabase | null = null;
  let world: World;
  let eve: TestClient;
  let box: string;
  const SECRET = "Merger with Acme";

  beforeAll(async () => {
    if (database === "PostgreSQL") fresh = await freshDatabase();
    world = await buildWorld(fresh ? { database: await fresh.open() } : {});
    const editors = await makeGroup(world.admin, "Box editors");
    eve = await world.server.addUser(world.admin, {
      email: "eve@example.com",
      name: "Eve Editor",
      groupIds: [editors],
    });
    box = (
      await world.admin.ok(collectionRoutes.create, {
        body: { name: "Box", parentId: world.ids.shared },
      })
    ).id;
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [...content.grants, { groupId: editors, collectionId: box, level: "edit" }],
      },
    });
    const db = world.server.services.db;
    // 1,100 questions on hr.salaries, which Eve may not see, in the box she may edit.
    const questionNames = [
      ...Array.from({ length: 1000 }, (_, i) => `Budget line ${String(i + 1).padStart(4, "0")}`),
      SECRET,
      ...Array.from({ length: 99 }, (_, i) => `Zeta ${String(i + 1).padStart(2, "0")}`),
    ];
    await db.execute(sql`
      insert into questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
        read_tables, reads_basis, built_on, depth, visualization, result_columns, revision, created_at, updated_at)
      select gen_random_uuid(), ${box}::uuid, n.name, n.key, q.datasource_id, q.query_type, q.query,
        q.read_tables, q.reads_basis, q.built_on, q.depth, q.visualization, q.result_columns, 1, now(), now()
      from questions q, unnest(${sql.param(questionNames)}::text[],
        ${sql.param(questionNames.map((name) => nameSortKey(name)))}::text[]) as n(name, key)
      where q.id = ${world.ids.salariesQuestion}::uuid`);
    // 1,001 dashboards in Finance, which the viewer may not see at all, holding the words searched.
    const dashboardNames = [
      ...Array.from({ length: 1000 }, (_, i) => `Deal ${String(i + 1).padStart(4, "0")} xq`),
      `${SECRET} xq`,
    ];
    await db.execute(sql`
      insert into dashboards (id, collection_id, name, sort_key, parameters, revision, created_at, updated_at)
      select gen_random_uuid(), ${world.ids.finance}::uuid, n.name, n.key, '[]'::jsonb, 1, now(), now()
      from unnest(${sql.param(dashboardNames)}::text[],
        ${sql.param(dashboardNames.map((name) => nameSortKey(name)))}::text[]) as n(name, key)`);
  }, 600_000);

  afterAll(async () => {
    await world.server.stop();
    await fresh?.drop();
  });

  it("lists an editor's probe among a collection's items whatever its name", async () => {
    let probe = await eve.ok(dashboardRoutes.create, {
      body: { name: "aaa probe", collectionId: box },
    });
    const listed = async (name: string) => {
      probe = await eve.ok(dashboardRoutes.save, {
        params: { id: probe.id },
        body: { ...documentOf(probe), name },
      });
      const part = await eve.ok(collectionRoutes.items, {
        params: { id: box },
        query: { sort: "name", limit: 1 },
      });
      return part.items.some((item) => item.id === probe.id) && part.nextCursor === null;
    };
    expect(await listed("aaa probe")).toBe(true);
    expect(await listed("zzzz probe")).toBe(true);
    const { found, answers } = await attack(listed, 4);
    expect([...answers]).toEqual([true]);
    expect(SECRET.toLowerCase().startsWith(found)).toBe(false);
  }, 600_000);

  it("finds a viewer's probe in their own collection whatever its name", async () => {
    const viewer = world.viewer;
    expect(
      (await viewer.call(collectionRoutes.get, { params: { id: world.ids.finance } })).status,
    ).toBe(404);
    let probe = await viewer.ok(dashboardRoutes.create, {
      body: { name: "aaa xq", collectionId: world.ids.viewerPersonal },
    });
    // The probe holds the words searched, so it ranks with the hidden names that hold them.
    const listed = async (name: string) => {
      probe = await viewer.ok(dashboardRoutes.save, {
        params: { id: probe.id },
        body: { ...documentOf(probe), name: `${name} xq` },
      });
      const part = await viewer.ok(searchRoutes.search, { query: { q: "xq", limit: 1 } });
      return part.items[0]?.id === probe.id && part.nextCursor === null;
    };
    expect(await listed("aaa")).toBe(true);
    expect(await listed("nnn")).toBe(true);
    const { found, answers } = await attack(listed, 4);
    expect([...answers]).toEqual([true]);
    expect(SECRET.toLowerCase().startsWith(found)).toBe(false);
    expect("finance".startsWith(found)).toBe(false);
  }, 600_000);
});
