import {
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  metadataRoutes,
  nameSortKey,
  newId,
  permissionRoutes,
  questionRoutes,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool } from "../src/agents/registry.ts";
import { readAgentSettings } from "../src/agents/settings.ts";
import { verifyAccessToken } from "../src/identity/access-tokens.ts";
import { HERE, makeToken, turnOnAgents } from "./support/agents.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { insertCollections } from "./support/rows.ts";
import { makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What a part of a list holds and where it stops depend only on what its
 * reader may see. The same requests are made before and after a great
 * deal they may not see is added beside what they may (questions on data
 * they may not see, questions built on others deeper than a run reads, a
 * collection shut to them, another person's own collection, the trash,
 * tables of a schema shut to them, a hidden child of a collection with
 * none of its own), named to fall between and around
 * theirs; every list and search answers the same, part for part: the
 * same things, cursors of the same length, the same word on whether more
 * follow. A token's tools read the same lists. And on a database that
 * counts what it answers, each list's statements answer the same rows
 * for the judge to read: what is hidden is never read to be left out, so
 * neither the work nor the time of a list tells of it.
 */

/** One part as its reader receives it, without the cursor's own bytes, which are sealed anew each time. */
interface Seen {
  items: string;
  cursorLength: number | null;
}

type Read = (
  cursor: string | undefined,
  limit: number,
) => Promise<{
  items: unknown[];
  nextCursor: string | null;
}>;

/** Every part of a list, read with parts of `limit`. */
async function walk(read: Read, limit: number, name: string): Promise<Seen[]> {
  const parts: Seen[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 200; guard++) {
    const part = await read(cursor, limit);
    parts.push({
      items: JSON.stringify(part.items),
      cursorLength: part.nextCursor === null ? null : part.nextCursor.length,
    });
    if (part.nextCursor === null) return parts;
    cursor = part.nextCursor;
  }
  throw new Error(`The list ${name} did not end.`);
}

/**
 * The rows a walk's lists answered to be judged: those of the statements
 * that read a list's candidates a part at a time (`db/pages.ts`,
 * `readKeyed`), which end in their key's order, by id last, and a limit.
 */
function candidateRows(queries: readonly { text: string; rows: number }[]): number {
  const keyed = /"(questions|collections|dashboards|tables)"\."id" (asc|desc) limit \$\d+\s*$/;
  return queries.filter((query) => keyed.test(query.text)).reduce((n, q) => n + q.rows, 0);
}

const DATABASES = hasPostgres ? (["PGlite", "PostgreSQL"] as const) : (["PGlite"] as const);

describe.each(DATABASES)("what a part of a list says, on %s", (database) => {
  let fresh: FreshDatabase | null = null;
  let counted: CountedDatabase | null = null;
  let world: World;
  let eve: TestClient;
  let box: string;
  let leaf: string;
  let editors: string;
  let tool: (
    input: Record<string, unknown>,
  ) => Promise<{ items: unknown[]; nextCursor: string | null }>;

  beforeAll(async () => {
    if (database === "PostgreSQL") fresh = await freshDatabase();
    else counted = await openCountedDatabase();
    world = await buildWorld({
      database: fresh ? await fresh.open() : (counted as CountedDatabase).database,
    });
    const { admin } = world;
    editors = await makeGroup(admin, "Box editors");
    eve = await world.server.addUser(admin, {
      email: "eve@example.com",
      name: "Eve Editor",
      groupIds: [editors],
    });
    box = (
      await admin.ok(collectionRoutes.create, {
        body: { name: "Box e", parentId: world.ids.shared },
      })
    ).id;
    leaf = (
      await admin.ok(collectionRoutes.create, {
        body: { name: "Leaf e", parentId: world.ids.shared },
      })
    ).id;
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [...content.grants, { groupId: editors, collectionId: box, level: "edit" }],
      },
    });
    const data = await admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: world.ids.source },
      body: {
        revision: data.revision,
        grants: [
          ...data.grants,
          {
            groupId: editors,
            datasourceId: world.ids.source,
            scope: { kind: "source" },
            level: "query",
          },
          {
            groupId: editors,
            datasourceId: world.ids.source,
            scope: { kind: "schema", schema: "hr" },
            level: "none",
          },
          // Customers, which questions on orders reach through its key, is shut to both.
          ...[EVERYONE_GROUP_ID, editors].map((groupId) => ({
            groupId,
            datasourceId: world.ids.source,
            scope: { kind: "table" as const, tableId: world.ids.customers },
            level: "none" as const,
          })),
        ],
      },
    });
    // What they may see: a few of everything, named among what will be hidden.
    for (const [name, collectionId] of [
      ["Report e one", world.ids.shared],
      ["e report two", box],
      ["Zeta e", box],
    ] as const) {
      await admin.ok(questionRoutes.create, {
        body: { name, collectionId, query: world.orders() },
      });
      await admin.ok(dashboardRoutes.create, { body: { name: `${name} board`, collectionId } });
    }
    await eve.ok(dashboardRoutes.create, { body: { name: "Eve's e", collectionId: box } });
    const trashed = await eve.ok(dashboardRoutes.create, {
      body: { name: "Thrown e", collectionId: box },
    });
    await eve.ok(dashboardRoutes.trash, { params: { id: trashed.id }, body: { revision: 1 } });

    await turnOnAgents(admin);
    const token = await makeToken(eve, ["content:read"]);
    const verified = await verifyAccessToken(world.server.services, token.secret, HERE);
    const invocation = verified?.subject.invocation;
    if (!verified || !invocation) throw new Error("The token was not verified.");
    const subject = { ...verified.subject, invocation };
    tool = async (input) => {
      const settings = {
        ...(await readAgentSettings(world.server.services.db)),
        tokenBudget: {
          calls: 100_000,
          statements: 100_000,
          rows: 1e9,
          bytes: 1e12,
          bytesRead: null,
        },
      };
      const outcome = await callTool(world.server.services, subject, "find_content", input, {
        settings,
        signal: new AbortController().signal,
        request: null,
      });
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.refusal));
      const answer = outcome.output as { data: { items: unknown[] }; nextCursor: string | null };
      return { items: answer.data.items, nextCursor: answer.nextCursor };
    };
  }, 300_000);

  afterAll(async () => {
    await world.server.stop();
    await fresh?.drop();
  });

  /**
   * Every list and search each reader may ask for, part by part, and the
   * rows each one's statements answered for its judge (on the counting
   * database).
   */
  async function readEverything(): Promise<{
    seen: Record<string, Seen[]>;
    work: Record<string, number>;
  }> {
    const seen: Record<string, Seen[]> = {};
    const work: Record<string, number> = {};
    const walked = async (name: string, read: Read, limit: number) => {
      if (counted === null) return walk(read, limit, name);
      const measured = await counted.measure(() => walk(read, limit, name));
      work[name] = candidateRows(measured.queries);
      return measured.value;
    };
    const lists: [string, TestClient, Read][] = [];
    for (const [who, client] of [
      ["viewer", world.viewer],
      ["eve", eve],
    ] as const) {
      const at = (cursor: string | undefined, limit: number) => ({
        limit,
        ...(cursor ? { cursor } : {}),
      });
      for (const q of [undefined, "report", "e"]) {
        lists.push([
          `${who} search ${q}`,
          client,
          (cursor, limit) =>
            client.ok(searchRoutes.search, {
              query: { ...at(cursor, limit), ...(q ? { q } : {}) },
            }),
        ]);
      }
      lists.push([
        `${who} search questions e`,
        client,
        (cursor, limit) =>
          client.ok(searchRoutes.search, {
            query: { ...at(cursor, limit), q: "e", type: "question" },
          }),
      ]);
      lists.push([
        `${who} collections e`,
        client,
        async (cursor, limit) => {
          const part = await client.ok(searchRoutes.collections, {
            query: { ...at(cursor, limit), q: "e" },
          });
          return { items: part.collections, nextCursor: part.nextCursor };
        },
      ]);
      for (const id of [world.ids.shared, box]) {
        for (const sort of ["name", "type", "updated"] as const) {
          for (const direction of ["asc", "desc"] as const) {
            lists.push([
              `${who} items ${id === box ? "box" : "shared"} ${sort} ${direction}`,
              client,
              (cursor, limit) =>
                client.ok(collectionRoutes.items, {
                  params: { id },
                  query: { ...at(cursor, limit), sort, direction },
                }),
            ]);
          }
        }
      }
      for (const id of [world.ids.shared, box]) {
        lists.push([
          `${who} children ${id === box ? "box" : "shared"}`,
          client,
          async (cursor, limit) => {
            const part = await client.ok(collectionRoutes.children, {
              params: { id },
              query: at(cursor, limit),
            });
            return { items: part.collections, nextCursor: part.nextCursor };
          },
        ]);
      }
      lists.push([
        `${who} tree`,
        client,
        async () => ({ items: [await client.ok(collectionRoutes.tree, {})], nextCursor: null }),
      ]);
      lists.push([
        `${who} trash`,
        client,
        (cursor, limit) => client.ok(trashRoutes.list, { query: at(cursor, limit) }),
      ]);
      lists.push([
        `${who} tables`,
        client,
        async (cursor, limit) => {
          const part = await client.ok(metadataRoutes.tableList, {
            params: { id: world.ids.source },
            query: at(cursor, limit),
          });
          return { items: part.tables, nextCursor: part.nextCursor };
        },
      ]);
      lists.push([
        `${who} search tables e`,
        client,
        async (cursor, limit) => {
          const part = await client.ok(searchRoutes.tables, {
            query: { ...at(cursor, limit), q: "e" },
          });
          return { items: part.tables, nextCursor: part.nextCursor };
        },
      ]);
      lists.push([
        `${who} questions to build on`,
        client,
        async (cursor, limit) => {
          const part = await client.ok(metadataRoutes.questions, {
            params: { id: world.ids.source },
            query: at(cursor, limit),
          });
          return { items: part.questions, nextCursor: part.nextCursor };
        },
      ]);
    }
    for (const [name, , read] of lists) {
      for (const limit of [2, 50]) {
        seen[`${name} by ${limit}`] = await walked(`${name} by ${limit}`, read, limit);
      }
    }
    for (const words of [undefined, "report", "e"]) {
      for (const limit of [1, 25]) {
        const name = `eve's token find_content ${words} by ${limit}`;
        seen[name] = await walked(
          name,
          (cursor, size) =>
            tool({ ...(words ? { words } : {}), limit: size, ...(cursor ? { cursor } : {}) }),
          limit,
        );
      }
    }
    return { seen, work };
  }

  /** A great deal neither reader may see, named to fall among what they may. */
  async function addHidden(): Promise<void> {
    const { admin } = world;
    const db = world.server.services.db;
    const at = world.server.clock.now();
    const names = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix} ${String(index).padStart(4, "0")}`);
    // Questions on hr, which neither may see, in Shared and in the box, ranking with theirs.
    const copy = async (collectionId: string, list: string[], of = world.ids.salariesQuestion) =>
      db.execute(sql`
        insert into questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
          read_tables, reads_basis, built_on, depth, visualization, result_columns, revision, created_at,
          updated_at)
        select n.id, ${collectionId}::uuid, n.name, n.key, q.datasource_id, q.query_type, q.query,
          q.read_tables, q.reads_basis, q.built_on, q.depth, q.visualization, q.result_columns, 1,
          q.created_at, q.updated_at
        from questions q, unnest(${sql.param(list.map(() => newId()))}::uuid[],
          ${sql.param(list)}::text[], ${sql.param(list.map((name) => nameSortKey(name)))}::text[]) as n(id, name, key)
        where q.id = ${of}::uuid`);
    await copy(world.ids.shared, [
      ...names("Report e", 700),
      ...names("e", 300),
      ...names("Zeta e", 200),
    ]);
    await copy(box, [...names("Report e", 600), ...names("e report", 500), ...names("aaa e", 100)]);
    // Questions on orders that read customers through its key, which neither may see.
    await copy(
      world.ids.shared,
      [...names("Report e key", 500), ...names("e key", 300)],
      world.ids.viaQuestion,
    );
    await copy(box, names("e report key", 400), world.ids.viaQuestion);
    // Questions whose reads are not written (as a newer release's might not be), and some
    // whose reads through keys are stale: hidden by the statements from all but their own.
    await copy(box, names("e unread", 1100));
    await db.execute(sql`update questions set read_tables = null, reads_basis = null, built_on = null
      where name like 'e unread %'`);
    await copy(box, names("e stale key", 300), world.ids.viaQuestion);
    await db.execute(sql`update questions
      set reads_basis = jsonb_set(reads_basis, '{generation}', '-5'::jsonb)
      where name like 'e stale key %'`);
    // Questions on orders, which both may read, saved by a newer release in a document of a
    // version this one cannot read: no one here may open them, nor one built on them.
    await copy(world.ids.shared, names("Report e newer", 200), world.ids.ordersQuestion);
    await copy(box, names("e newer", 200), world.ids.ordersQuestion);
    await db.execute(sql`update questions set query = jsonb_set(query, '{version}', '2'::jsonb)
      where name like 'Report e newer %' or name like 'e newer %'`);
    await db.execute(sql`
      insert into questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
        read_tables, built_on, depth, visualization, result_columns, revision, created_at, updated_at)
      select ${newId()}::uuid, ${box}::uuid, 'Report e on newer', ${nameSortKey("Report e on newer")}, q.datasource_id,
        'structured', jsonb_build_object('type', 'structured', 'version', 1, 'datasourceId', q.datasource_id,
          'source', jsonb_build_object('type', 'question', 'questionId', q.id), 'stages', jsonb_build_array('{}'::jsonb)),
        '[]'::jsonb, array[q.id], 1, q.visualization, '[]'::jsonb, 1, q.created_at, q.updated_at
      from questions q where q.name = 'e newer 0000'`);
    // Questions built on that one: what they read is hidden too.
    await db.execute(sql`
      insert into questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
        read_tables, built_on, depth, visualization, result_columns, revision, created_at, updated_at)
      select ${newId()}::uuid, ${box}::uuid, 'Report e built', ${nameSortKey("Report e built")}, q.datasource_id,
        'structured', jsonb_build_object('type', 'structured', 'version', 1, 'datasourceId', q.datasource_id,
          'source', jsonb_build_object('type', 'question', 'questionId', q.id), 'stages', jsonb_build_array('{}'::jsonb)),
        '[]'::jsonb, array[q.id], 1, q.visualization, '[]'::jsonb, 1, q.created_at, q.updated_at
      from questions q where q.id = ${world.ids.salariesQuestion}::uuid`);
    // Questions on orders, which both may read, on a chain of questions in the trash that a
    // change at its foot made deeper than a run reads: no one but an administrator opens them.
    const onQuestion = (questionId: string) => ({
      ...world.orders(),
      source: { type: "question" as const, questionId },
    });
    const foot = await admin.ok(questionRoutes.create, {
      body: { name: "Deep 0", collectionId: world.ids.shared, query: world.orders() },
    });
    const chain = [foot.id];
    for (let level = 1; level <= 8; level++) {
      const made = await admin.ok(questionRoutes.create, {
        body: {
          name: `Deep ${level}`,
          collectionId: world.ids.shared,
          query: onQuestion(chain.at(-1) ?? ""),
        },
      });
      chain.push(made.id);
    }
    const under = await admin.ok(questionRoutes.create, {
      body: { name: "Deep under", collectionId: world.ids.shared, query: world.orders() },
    });
    await admin.ok(questionRoutes.update, {
      params: { id: foot.id },
      body: { revision: foot.revision, query: onQuestion(under.id) },
    });
    for (const id of [under.id, ...chain]) {
      const question = await admin.ok(questionRoutes.get, { params: { id } });
      await admin.ok(questionRoutes.trash, {
        params: { id },
        body: { revision: question.revision },
      });
    }
    const top = chain.at(-1) ?? "";
    await copy(world.ids.shared, [...names("Report e deep", 300), ...names("e deep", 200)], top);
    await copy(box, names("e report deep", 300), top);
    // A collection shut to everyone but administrators, in Shared, in the box, and under the leaf.
    const shut: string[] = [];
    for (const parentId of [world.ids.shared, box, leaf]) {
      const made = await admin.ok(collectionRoutes.create, {
        body: { name: "Report e secret", parentId },
      });
      shut.push(made.id);
    }
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          ...shut.flatMap((collectionId) =>
            [EVERYONE_GROUP_ID, editors].map((groupId) => ({
              groupId,
              collectionId,
              level: "none" as const,
            })),
          ),
        ],
      },
    });
    const inside = [...names("Report e", 600), ...names("e", 600)];
    await db.execute(sql`
      insert into dashboards (id, collection_id, name, sort_key, parameters, revision, created_at, updated_at)
      select n.id, ${shut[0]}::uuid, n.name, n.key, '[]'::jsonb, 1, ${at}, ${at}
      from unnest(${sql.param(inside.map(() => newId()))}::uuid[], ${sql.param(inside)}::text[],
        ${sql.param(inside.map((name) => nameSortKey(name)))}::text[]) as n(id, name, key)`);
    await insertCollections(
      db,
      names("e shut", 400).map((name) => ({
        id: newId(),
        parentId: shut[1] ?? "",
        personalOwnerId: null,
        name,
      })),
      at,
    );
    // The administrator's own collection.
    const own = (await admin.me()).user;
    await insertCollections(
      db,
      names("Report e mine", 400).map((name) => ({
        id: newId(),
        parentId: own.personalCollectionId,
        personalOwnerId: own.id,
        name,
      })),
      at,
    );
    // The trash: what neither may restore.
    for (const name of ["Report e gone", "e gone"]) {
      const made = await admin.ok(dashboardRoutes.create, {
        body: { name, collectionId: world.ids.finance },
      });
      await admin.ok(dashboardRoutes.trash, { params: { id: made.id }, body: { revision: 1 } });
      const shared = await admin.ok(dashboardRoutes.create, {
        body: { name, collectionId: world.ids.shared },
      });
      await admin.ok(dashboardRoutes.trash, { params: { id: shared.id }, body: { revision: 1 } });
    }
    // Tables of hr, a schema shut to both.
    const tables = names("e table", 300);
    await db.execute(sql`
      insert into tables (id, datasource_id, schema, name, display_name, kind, edited, created_at, updated_at)
      select n.id, ${world.ids.source}::uuid, 'hr', n.name, n.name, 'table', '[]'::jsonb, ${at}, ${at}
      from unnest(${sql.param(tables.map(() => newId()))}::uuid[], ${sql.param(tables)}::text[]) as n(id, name)`);
  }

  it("is the same whatever they may not see is beside it", async () => {
    const before = await readEverything();
    await addHidden();
    const after = await readEverything();
    // Something of each was read: the lists are not all empty.
    expect(
      Object.values(before.seen).filter((parts) => parts.some((part) => part.items !== "[]"))
        .length,
    ).toBeGreaterThan(80);
    for (const name of Object.keys(before.seen))
      expect({ name, parts: after.seen[name] }).toEqual({ name, parts: before.seen[name] });
    if (counted === null) return;
    // And so is the work: what each list's statements answered for its judge to read.
    expect(Object.values(before.work).filter((rows) => rows > 0).length).toBeGreaterThan(80);
    for (const name of Object.keys(before.work))
      expect({ name, rows: after.work[name] }).toEqual({ name, rows: before.work[name] });
  }, 600_000);
});
