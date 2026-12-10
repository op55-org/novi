import {
  collectionRoutes,
  EVERYONE_GROUP_ID,
  nameSortKey,
  newId,
  permissionRoutes,
  questionRoutes,
  searchRoutes,
  trashRoutes,
  userRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { collections, questions } from "../src/db/schema.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { makeGroup, revisionOf } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The order of lists by name, and what a part of a list tells: names in
 * the order people read them, the same on every database; a part's cursor
 * that says only that something visible follows (or that the server
 * stopped reading), always of one length; and parts that read what they
 * need, through an index on each order.
 */

describe("names in the order people read them", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("lists a collection's items, search, and people by name, digits by value, case and accents aside", async () => {
    const box = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Ordering", parentId: world.ids.shared },
    });
    const names = ["Report 10", "Zoe", "report 9", "Émile", "emile", "Report 100", "Eve"];
    for (const name of names) {
      await world.admin.ok(questionRoutes.create, {
        body: { name, collectionId: box.id, query: world.orders() },
      });
    }
    const listed = await world.admin.ok(collectionRoutes.items, { params: { id: box.id } });
    expect(listed.items.map((item) => item.name)).toEqual([
      "emile",
      "Émile",
      "Eve",
      "report 9",
      "Report 10",
      "Report 100",
      "Zoe",
    ]);
    const falling = await world.admin.ok(collectionRoutes.items, {
      params: { id: box.id },
      query: { direction: "desc" },
    });
    expect(falling.items.map((item) => item.name)).toEqual(
      listed.items.map((item) => item.name).reverse(),
    );
    // Search keeps its ranking (names that start with the words first) and breaks ties by name.
    const found = await world.admin.ok(searchRoutes.search, { query: { q: "report" } });
    expect(found.items.map((item) => item.name)).toEqual(["report 9", "Report 10", "Report 100"]);

    for (const name of ["Zoë Zander", "Émile Ernst", "Adam 10", "Adam 9"]) {
      await world.server.addUser(world.admin, {
        email: `${nameSortKey(name).replace(/[^a-z0-9]/g, "")}@example.com`,
        name,
      });
    }
    const people = await world.admin.ok(userRoutes.list, { query: { limit: 100 } });
    expect(people.users.map((user) => user.name)).toEqual([
      "Ada Admin",
      "Adam 9",
      "Adam 10",
      "Ana Analyst",
      "Émile Ernst",
      "Sam Seller",
      "Vic Viewer",
      "Zoë Zander",
    ]);
  });

  it("writes the sort key wherever a name is written", async () => {
    const made = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Straße 2", parentId: world.ids.shared },
    });
    const renamed = await world.analyst.ok(collectionRoutes.update, {
      params: { id: made.id },
      body: { revision: made.revision, name: "Strasse 1" },
    });
    const [row] = await world.server.services.db
      .select({ sortKey: collections.sortKey })
      .from(collections)
      .where(eq(collections.id, renamed.id));
    expect(row?.sortKey).toBe(nameSortKey("Strasse 1"));
    // Nothing is left without a key, whoever wrote it.
    for (const table of ["collections", "dashboards", "questions", "users"]) {
      const result = await world.server.services.db.execute(
        sql`select count(*)::int as n from ${sql.identifier(table)} where sort_key = ''`,
      );
      expect(rowsOf(result)[0]).toEqual({ n: 0 });
    }
  });
});

describe("a name a list cannot show", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("is refused when it holds control characters", async () => {
    const error = await world.analyst.fails(
      collectionRoutes.create,
      { body: { name: "\u0001".repeat(255), parentId: world.ids.shared } },
      "invalid-request",
    );
    expect(error.message).toContain(
      "A name cannot hold line breaks, tabs, or characters that are not shown or that change the direction of text. Remove the hidden character U+0001.",
    );
  });

  it("never makes a cursor that does not fit, or one whose length tells of the key", async () => {
    const longest = ['"'.repeat(255), "\\".repeat(255), "😀".repeat(127), "ﷺ".repeat(255)];
    for (const name of longest) {
      await world.analyst.ok(collectionRoutes.create, {
        body: { name, parentId: world.ids.shared },
      });
    }
    const lengths = new Set<number>();
    let cursor: string | undefined;
    let seen = 0;
    for (let guard = 0; guard < 50; guard++) {
      const part = await world.viewer.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 1, ...(cursor ? { cursor } : {}) },
      });
      seen += part.items.length;
      if (part.nextCursor === null) break;
      lengths.add(part.nextCursor.length);
      cursor = part.nextCursor;
    }
    expect(seen).toBeGreaterThanOrEqual(longest.length);
    expect([...lengths]).toHaveLength(1);
    expect([...lengths][0]).toBeLessThanOrEqual(2048);
  });
});

describe("what a part of a list tells", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("says nothing of a collection its reader may not see, whatever their own names", async () => {
    // Eve may edit Shared, and may not see a collection in it.
    const editors = await makeGroup(world.admin, "Shared editors");
    const eve = await world.server.addUser(world.admin, {
      email: "eve@example.com",
      name: "Eve Editor",
      groupIds: [editors],
    });
    const secret = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Merger with Acme", parentId: world.ids.shared },
    });
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: editors, collectionId: world.ids.shared, level: "edit" },
          { groupId: editors, collectionId: secret.id, level: "none" },
          { groupId: EVERYONE_GROUP_ID, collectionId: secret.id, level: "none" },
        ],
      },
    });
    const all = await eve.ok(collectionRoutes.items, { params: { id: world.ids.shared } });
    expect(all.items.map((item) => item.name)).not.toContain("Merger with Acme");

    // Her probe: a collection of her own, renamed at will. In the order by kind, falling,
    // collections come last by name; a part that ends at the probe is the whole list.
    const probe = await eve.ok(collectionRoutes.create, {
      body: { name: "probe", parentId: world.ids.shared },
    });
    let revision = probe.revision;
    const visible = all.items.length + 1;
    const answers = new Set<string | null>();
    for (const name of ["a", "m", "merger", "merger with acme", "merger with acmf", "n", "~~"]) {
      const renamed = await eve.ok(collectionRoutes.update, {
        params: { id: probe.id },
        body: { revision, name },
      });
      revision = renamed.revision;
      const part = await eve.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { sort: "type", direction: "desc", limit: visible },
      });
      expect(part.items.at(-1)?.id).toBe(probe.id);
      answers.add(part.nextCursor);
    }
    // One answer, whichever side of the hidden name hers is on: nothing follows.
    expect([...answers]).toEqual([null]);
  });

  it("ends a list when nothing its reader may see follows, though something hidden does", async () => {
    // Shared holds "Salaries" (on hr, hidden from the viewer).
    const whole = await world.viewer.ok(collectionRoutes.items, {
      params: { id: world.ids.shared },
    });
    const exact = await world.viewer.ok(collectionRoutes.items, {
      params: { id: world.ids.shared },
      query: { limit: whole.items.length },
    });
    expect(exact.items).toEqual(whole.items);
    expect(exact.nextCursor).toBeNull();
    const first = await world.viewer.ok(collectionRoutes.items, {
      params: { id: world.ids.shared },
      query: { limit: 1 },
    });
    expect(first.nextCursor).not.toBeNull();
  });
});

describe("what a part reads", () => {
  let counted: CountedDatabase;
  let world: World;
  /** Ten thousand questions in one collection. */
  let big: string;

  beforeAll(async () => {
    counted = await openCountedDatabase();
    world = await buildWorld({ database: counted.database });
    big = (
      await world.admin.ok(collectionRoutes.create, {
        body: { name: "Ten thousand", parentId: world.ids.shared },
      })
    ).id;
    const [template] = await world.server.services.db
      .select()
      .from(questions)
      .where(eq(questions.id, world.ids.ordersQuestion));
    if (!template) throw new Error("No question to copy.");
    const at = world.server.clock.now().getTime();
    for (let start = 0; start < 10_000; start += 1000) {
      await world.server.services.db.insert(questions).values(
        Array.from({ length: 1000 }, (_, offset) => {
          const index = start + offset;
          const name = `Question ${index}`;
          const when = new Date(at - index * 1000);
          return {
            ...template,
            id: newId(),
            collectionId: big,
            name,
            sortKey: nameSortKey(name),
            updatedAt: when,
            archivedAt: index % 10 === 0 ? when : null,
          };
        }),
      );
    }
    await counted.client.query("analyze");
  }, 120_000);
  afterAll(() => world.server.stop());

  it("reads what an administrator's part needs, not a batch", async () => {
    const part = await counted.measure(() =>
      world.admin.ok(collectionRoutes.items, { params: { id: big }, query: { limit: 3 } }),
    );
    expect(part.value.items).toHaveLength(3);
    // Each kind is asked for the part and one more.
    const content = ["collections", "dashboards", "questions"].reduce(
      (sum, table) => sum + (part.byTable[table]?.rows ?? 0),
      0,
    );
    expect(content).toBeLessThanOrEqual(3 * 4 + 1);
  });

  it.each([
    ["name", "asc"],
    ["name", "desc"],
    ["type", "asc"],
    ["updated", "desc"],
  ] as const)(
    "pages a collection of ten thousand by %s %s through an index",
    async (sort, direction) => {
      const first = await world.admin.ok(collectionRoutes.items, {
        params: { id: big },
        query: { sort, direction, limit: 50 },
      });
      const later = await counted.measure(() =>
        world.admin.ok(collectionRoutes.items, {
          params: { id: big },
          query: { sort, direction, limit: 50, cursor: first.nextCursor ?? undefined },
        }),
      );
      expect(later.value.items).toHaveLength(50);
      const read = later.queries.filter((query) => /from "questions"/.test(query.text));
      expect(read).toHaveLength(1);
      const plan = await planOf(counted, read[0]!);
      // An index in the list's order: the collection's own, or the newest overall where it holds most.
      expect(plan).toMatch(
        /Index (Only )?Scan( Backward)? using questions_(items_name|items_updated|updated)_idx/,
      );
      expect(plan).not.toMatch(/Sort/);
      expect(read[0]?.rows).toBeLessThanOrEqual(51);
    },
  );

  it("pages the trash, the newest first, through an index", async () => {
    const first = await world.admin.ok(trashRoutes.list, { query: { limit: 20 } });
    const later = await counted.measure(() =>
      world.admin.ok(trashRoutes.list, {
        query: { limit: 20, cursor: first.nextCursor ?? undefined },
      }),
    );
    expect(later.value.items).toHaveLength(20);
    const read = later.queries.find((query) => /from "questions"/.test(query.text));
    if (!read) throw new Error("The trash read no questions.");
    expect(await planOf(counted, read)).toMatch(/Index Scan Backward using questions_trash_idx/);
  });

  it("searches without reading what a part does not show", async () => {
    const part = await counted.measure(() =>
      world.admin.ok(searchRoutes.search, { query: { limit: 20 } }),
    );
    const read = part.queries.find((query) => /from "questions"/.test(query.text));
    if (!read) throw new Error("The search read no questions.");
    expect(await planOf(counted, read)).toMatch(/Index Scan Backward using questions_updated_idx/);
    expect(read.rows).toBeLessThanOrEqual(21);
  });

  it("keeps the trash's own revision rules", async () => {
    // A question restored from the trash leaves it; its revision moved.
    const [trashed] = await world.server.services.db
      .select({ id: questions.id })
      .from(questions)
      .where(sql`${questions.archivedAt} is not null and ${questions.collectionId} = ${big}`)
      .limit(1);
    if (!trashed) throw new Error("Nothing in the trash.");
    const revision = await revisionOf(world.server, "question", trashed.id);
    const restored = await world.admin.ok(questionRoutes.restore, {
      params: { id: trashed.id },
      body: { revision },
    });
    expect(restored.revision).toBe(revision + 1);
  });
});

/** The plan of a statement a part ran, as the database chose it with its values. */
async function planOf(
  counted: CountedDatabase,
  query: { text: string; params: unknown[] },
): Promise<string> {
  const result = await counted.client.query<{ "QUERY PLAN": string }>(
    `explain ${query.text}`,
    query.params,
  );
  return result.rows.map((row) => row["QUERY PLAN"]).join("\n");
}
