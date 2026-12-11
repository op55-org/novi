import {
  type AgentScope,
  type ContentLevel,
  col,
  type DataLevel,
  dataLevels,
  EVERYONE_GROUP_ID,
  newId,
  type Query,
  querySchema,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AccessChecker, accessFor, contentAllows } from "../src/access/checker.ts";
import { queryAccess } from "../src/access/query-access.ts";
import { collectionAllows, tableAllows } from "../src/access/statements.ts";
import { judgeRows, listedColumns, placeAllows, readsAllow } from "../src/content/items.ts";
import { questionReads, refreshQuestionReads } from "../src/content/reads.ts";
import { rowsOf } from "../src/db/database.ts";
import { MAX_DEPTH, writeDepths } from "../src/db/question-reads.ts";
import { questions } from "../src/db/schema.ts";
import { loadUserSubject, type UserSubject } from "../src/identity/subject.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { insertCollections } from "./support/rows.ts";
import { makeGroup } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A list decides access in its statement (`access/statements.ts`) from
 * what the access module gives it; these hold the statement's decision
 * equal to the module's own (`collectionLevels`, `tableAccess`) over
 * generated trees and grants, for people in several groups, an
 * administrator, and agents held to some collections: `none` under
 * `edit`, a grant deep under a collection the person may not see,
 * personal collections, and the root.
 */

/** A small generator of numbers, the same every run for one seed. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T,
    chance: (p: number) => next() < p,
  };
}

const DATABASES = hasPostgres ? (["PGlite", "PostgreSQL"] as const) : (["PGlite"] as const);

describe.each(DATABASES)("a list's statement, on %s", (database) => {
  let fresh: FreshDatabase | null = null;
  let world: World;
  let people: UserSubject[];
  let shared: string[];
  let made: { id: string; depth: number; follows: boolean }[] = [];

  beforeAll(async () => {
    if (database === "PostgreSQL") fresh = await freshDatabase();
    world = await buildWorld(fresh ? { database: await fresh.open() } : {});
    const db = world.server.services.db;
    const at = world.server.clock.now();
    const groups = [
      EVERYONE_GROUP_ID,
      world.ids.analysts,
      world.ids.sales,
      await makeGroup(world.admin, "North"),
      await makeGroup(world.admin, "South"),
    ];
    const many = await world.server.addUser(world.admin, {
      email: "many@example.com",
      name: "Mo Many",
      groupIds: groups.slice(1),
    });
    const ids = [world.ids.analyst, world.ids.seller, world.ids.viewer, (await many.me()).user.id];
    const subjects = await Promise.all(
      [...ids, (await world.admin.me()).user.id].map((id) => loadUserSubject(db, id, null)),
    );
    people = subjects.flatMap((subject) => (subject ? [subject] : []));

    // A shared tree of 160 under the root, eight levels deep at most, and 12 in each person's own.
    const rng = random(7);
    const placed = [ROOT_COLLECTION_ID, world.ids.shared, world.ids.finance, world.ids.salesTeam];
    const depth = new Map(placed.map((id) => [id, id === ROOT_COLLECTION_ID ? 0 : 1]));
    const rows = [];
    for (let index = 0; index < 160; index++) {
      const parentId = rng.pick(placed.filter((id) => (depth.get(id) ?? 0) < 8));
      const id = newId();
      depth.set(id, (depth.get(parentId) ?? 0) + 1);
      placed.push(id);
      rows.push({ id, parentId, personalOwnerId: null, name: `Shared ${index}` });
    }
    for (const subject of people) {
      const own = [subject.personalCollectionId];
      for (let index = 0; index < 12; index++) {
        const id = newId();
        rows.push({
          id,
          parentId: rng.pick(own),
          personalOwnerId: subject.userId,
          name: `Own ${index}`,
        });
        own.push(id);
      }
    }
    await insertCollections(db, rows, at);
    shared = placed;

    // Grants on 60 places, the root among them, of every level, for every group.
    const levels: ContentLevel[] = ["none", "view", "edit"];
    const grants = new Map<string, ContentLevel>();
    for (let index = 0; index < 60; index++) {
      grants.set(`${rng.pick(groups)}/${rng.pick(placed)}`, rng.pick(levels));
    }
    // A grant under a personal collection, which nothing should heed.
    grants.set(`${EVERYONE_GROUP_ID}/${rows.at(-1)?.id}`, "edit");
    await db.execute(sql`delete from content_grants`);
    for (const [key, level] of grants) {
      const [groupId, collectionId] = key.split("/");
      await db.execute(
        sql`insert into content_grants (group_id, collection_id, level) values (${groupId}::uuid, ${collectionId}::uuid, ${level})`,
      );
    }

    // Tables in four schemas and none, and data grants of every scope and level on them.
    const schemas = ["public", "hr", "sales", "ops", null];
    for (let index = 0; index < 40; index++) {
      const schema = rng.pick(schemas);
      await db.execute(sql`
        insert into tables (id, datasource_id, schema, name, display_name, kind, edited, created_at, updated_at)
        values (${newId()}::uuid, ${world.ids.source}::uuid, ${schema}, ${`t${index}`}, ${`T${index}`}, 'table', '[]'::jsonb, ${at}, ${at})`);
    }
    // Each with a column, so what is built on it resolves.
    await db.execute(sql`
      insert into fields (id, table_id, name, display_name, database_type, base_type, position,
        nullable, primary_key, edited, created_at, updated_at)
      select gen_random_uuid(), t.id, 'id', 'ID', 'integer', 'integer', 0, false, true, '[]'::jsonb, ${at}, ${at}
      from tables t where t.name like 't%' and t.datasource_id = ${world.ids.source}::uuid`);
    // Half of them with a foreign key to another, which questions follow to read it.
    const keyed = rowsOf(
      await db.execute(sql`select id::text as id, schema, name from tables
        where name like 't%' and datasource_id = ${world.ids.source}::uuid order by name`),
    );
    for (const [index, table] of keyed.entries()) {
      if (index % 2 === 1) continue;
      const target = rng.pick(keyed);
      const foreignKey = {
        schema: target.schema === null ? null : String(target.schema),
        table: String(target.name),
        column: "id",
        declaredBy: "database",
      };
      await db.execute(sql`
        insert into fields (id, table_id, name, display_name, database_type, base_type, position,
          nullable, primary_key, foreign_key, edited, created_at, updated_at)
        values (gen_random_uuid(), ${String(table.id)}::uuid, 'ref', 'Ref', 'integer', 'integer', 1,
          true, false, ${JSON.stringify(foreignKey)}::jsonb, '[]'::jsonb, ${at}, ${at})`);
    }
    const tableIds = rowsOf(
      await db.execute(
        sql`select id::text as id from tables where datasource_id = ${world.ids.source}::uuid`,
      ),
    ).map((row) => String(row.id));
    const dataLevelsList: DataLevel[] = ["none", "view", "query"];
    await db.execute(sql`delete from data_grants`);
    const scopes = new Set<string>();
    for (let index = 0; index < 50; index++) {
      const groupId = rng.pick(groups);
      const kind = rng.pick(["source", "schema", "table"] as const);
      const schema = kind === "schema" ? rng.pick(schemas.filter((s) => s !== null)) : null;
      const tableId = kind === "table" ? rng.pick(tableIds) : null;
      const key = `${groupId}/${kind}/${schema}/${tableId}`;
      if (scopes.has(key)) continue;
      scopes.add(key);
      const level = rng.pick(dataLevelsList);
      await db.execute(sql`
        insert into data_grants (id, group_id, datasource_id, scope, schema, table_id, level)
        values (${newId()}::uuid, ${groupId}::uuid, ${world.ids.source}::uuid, ${kind}, ${schema}, ${tableId}::uuid, ${level})`);
    }

    // Questions on those tables, a third of them in chains as deep as twelve, some on a
    // question that is gone, some in SQL, some following a key (from a table, or from a
    // question's column), in collections of every kind, some made by each person.
    made = [];
    const tableRows = rowsOf(
      await db.execute(
        sql`select schema, name from tables where datasource_id = ${world.ids.source}::uuid`,
      ),
    );
    const places = [...placed, ...rows.map((row) => row.id)];
    for (let index = 0; index < 240; index++) {
      const id = newId();
      // The last thirty in one chain on the question before, so it is deeper than a list follows.
      const below =
        index >= 210
          ? (made.at(-1) ?? null)
          : made.length > 0 && rng.chance(0.45)
            ? rng.pick(made)
            : null;
      const gone = below === null && rng.chance(0.03);
      const native = below === null && !gone && rng.chance(0.1);
      const table = rng.pick(tableRows);
      // Through `ref`, where the table (or the question's) has it; a key that is not there
      // leaves the query unresolved.
      const follows = !native && rng.chance(0.35);
      const query: Query = native
        ? {
            type: "native",
            version: 1,
            datasourceId: world.ids.source,
            language: "sql",
            text: "select 1",
            tags: [],
          }
        : ({
            type: "structured",
            version: 1,
            datasourceId: world.ids.source,
            source:
              below !== null || gone
                ? { type: "question", questionId: below?.id ?? newId() }
                : {
                    type: "table",
                    schema: table.schema === null ? null : String(table.schema),
                    table: String(table.name),
                  },
            stages: follows
              ? [{ breakouts: [{ name: "via_id", expr: col("id", { via: ["ref"] }) }] }]
              : [{}],
          } as Query);
      const maker = rng.chance(0.5) ? rng.pick(people).userId : null;
      await db.execute(sql`
        insert into questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
          built_on, visualization, result_columns, revision, created_by, created_at, updated_at)
        values (${id}::uuid, ${rng.pick(places)}::uuid, ${`Q${index}`}, ${`q${index}`},
          ${world.ids.source}::uuid, ${query.type}, ${JSON.stringify(query)}::jsonb, null,
          (select visualization from questions where id = ${world.ids.ordersQuestion}::uuid),
          '[]'::jsonb, 1, ${maker}::uuid, ${at}, ${at})`);
      // Worked out as every writer does, once what it is built on is there.
      const reads = await questionReads(db, query, id);
      await db.execute(sql`
        update questions set read_tables = ${JSON.stringify(reads.readTables)}::jsonb,
          reads_basis = ${reads.readsBasis === null ? null : JSON.stringify(reads.readsBasis)}::jsonb,
          built_on = ${reads.builtOn === null ? null : `{${reads.builtOn.join(",")}}`}::uuid[]
        where id = ${id}::uuid`);
      await writeDepths(db, id);
      made.push({ id, depth: below === null ? 0 : below.depth + 1, follows });
    }
  }, 300_000);

  afterAll(async () => {
    await world.server.stop();
    await fresh?.drop();
  });

  /** Checkers for each person, and for agents held to some collections and sources. */
  function checkers(): { who: string; checker: AccessChecker }[] {
    const db = world.server.services.db;
    const rng = random(11);
    const out = people.map((subject) => ({
      who: subject.name,
      checker: accessFor({ db }, subject),
    }));
    const scopes: AgentScope[][] = [
      ["content:read"],
      ["content:read", "content:publish"],
      ["content:read", "data:read"],
    ];
    for (const subject of people) {
      for (const scopeSet of scopes) {
        const limited = rng.chance(0.6);
        const agent: UserSubject = {
          ...subject,
          invocation: {
            tokenId: newId(),
            client: { id: newId(), kind: "personal", name: null },
            scopes: new Set(scopeSet),
            dataSourceIds: rng.chance(0.5) ? new Set([world.ids.source]) : new Set([newId()]),
            collectionIds: limited
              ? new Set([rng.pick(shared), rng.pick(shared), subject.personalCollectionId])
              : null,
            tool: null,
          },
        };
        out.push({
          who: `${subject.name}'s agent (${scopeSet.join(" ")}${limited ? ", some collections" : ""})`,
          checker: accessFor({ db }, agent),
        });
      }
    }
    return out;
  }

  it("decides every collection as the access module does", async () => {
    const db = world.server.services.db;
    const all = rowsOf(await db.execute(sql`select id::text as id from collections`)).map((row) =>
      String(row.id),
    );
    let compared = 0;
    let partial = 0;
    for (const { who, checker } of checkers()) {
      const levels = await checker.collectionLevels(all);
      for (const need of ["view", "edit"] as const) {
        const condition = collectionAllows(await checker.contentReach(need), {
          path: sql`c.path`,
          personalOwnerId: sql`c.personal_owner_id`,
        });
        const decided = new Set(
          rowsOf(
            await db.execute(sql`select c.id::text as id from collections c where ${condition}`),
          ).map((row) => String(row.id)),
        );
        // True or false, never null: a condition that holds its `not` decides as well.
        const undecided = rowsOf(
          await db.execute(
            sql`select count(*)::int as n from collections c where (${condition}) is null`,
          ),
        );
        expect({ who, need, undecided: undecided[0]?.n }).toEqual({ who, need, undecided: 0 });
        const expected = all.filter((id) => contentAllows(levels.get(id) ?? "none", need));
        if (expected.length > 0 && expected.length < all.length) partial++;
        expect({ who, need, ids: [...decided].sort() }).toEqual({
          who,
          need,
          ids: [...expected].sort(),
        });
        compared += all.length;
      }
    }
    expect(compared).toBeGreaterThan(8000);
    // Most of them may see some of the tree and not the rest.
    expect(partial).toBeGreaterThan(20);
  });

  it("decides every table as the access module does", async () => {
    const db = world.server.services.db;
    const tables = rowsOf(
      await db.execute(
        sql`select id::text as id, datasource_id::text as source, schema from tables`,
      ),
    );
    for (const { who, checker } of checkers()) {
      for (const need of ["view", "query"] as const) {
        const condition = tableAllows(await checker.dataReach(need), {
          id: sql`t.id`,
          datasourceId: sql`t.datasource_id`,
          schema: sql`t.schema`,
        });
        const decided = new Set(
          rowsOf(
            await db.execute(sql`select t.id::text as id from tables t where ${condition}`),
          ).map((row) => String(row.id)),
        );
        const expected: string[] = [];
        for (const table of tables) {
          const access = await checker.tableAccess(String(table.source), {
            tableId: String(table.id),
            schema: table.schema === null ? null : String(table.schema),
          });
          if (dataLevels.allows(access.level, need)) expected.push(String(table.id));
        }
        expect({ who, need, ids: [...decided].sort() }).toEqual({
          who,
          need,
          ids: expected.sort(),
        });
      }
    }
  });

  /** What the statement lets through, and what the access module allows, of every question. */
  async function decideQuestions(checker: AccessChecker, need: "view" | "query") {
    const db = world.server.services.db;
    const services = world.server.services;
    const all = await db.select(listedColumns.question).from(questions);
    const where = sql`${await placeAllows(checker, "question", "view")} and ${await readsAllow(checker, need)}`;
    const decided = new Set(
      rowsOf(
        await db.execute(sql`select ${questions.id}::text as id from ${questions} where ${where}`),
      ).map((row) => String(row.id)),
    );
    // The module's judgment: where it is, and what it reads at `need`, at any depth.
    const seen = await judgeRows(
      services,
      checker,
      all.map((row) => ({ type: "question" as const, row })),
    );
    const expected = new Set<string>();
    for (const [index, item] of seen.entries()) {
      const row = all[index];
      if (item === null || row === undefined) continue;
      const query = querySchema.parse(row.query);
      if (need === "query" && (await queryAccess(services, checker, query)).level !== "query")
        continue;
      expected.add(row.id);
    }
    return { decided, expected };
  }

  /** The questions that are the person's own work: made by them, or in their own items. */
  async function ownWork(checker: AccessChecker): Promise<Set<string>> {
    const person = checker.person;
    if (person === null) return new Set();
    const rows = rowsOf(
      await world.server.services.db.execute(sql`
        select q.id::text as id from questions q left join collections c on c.id = q.collection_id
        where q.created_by = ${person}::uuid or c.personal_owner_id = ${person}::uuid`),
    );
    return new Set(rows.map((row) => String(row.id)));
  }

  /**
   * The person's own questions built on others deeper than a run reads,
   * which a list lets through to be judged after reading, so that a depth
   * left out of step never hides their own work.
   */
  async function ownTooDeep(checker: AccessChecker): Promise<Set<string>> {
    const own = await ownWork(checker);
    const rows = rowsOf(
      await world.server.services.db.execute(
        sql`select id::text as id from questions where depth > ${MAX_DEPTH}`,
      ),
    );
    return new Set(rows.map((row) => String(row.id)).filter((id) => own.has(id)));
  }

  /** Holds the statement's decision to the module's for everyone, however deep. */
  async function decidesAsTheModule() {
    const following = new Set(made.filter((each) => each.follows).map((each) => each.id));
    let refusedForBases = 0;
    let refusedForKeys = 0;
    for (const { who, checker } of checkers()) {
      const ownDeep = await ownTooDeep(checker);
      for (const need of ["view", "query"] as const) {
        const { decided, expected } = await decideQuestions(checker, need);
        // Everything the module allows is decided so, and nothing besides but their own work
        // too deep to read, judged after reading.
        expect({ who, need, missing: [...expected].filter((id) => !decided.has(id)) }).toEqual({
          who,
          need,
          missing: [],
        });
        const extra = [...decided].filter((id) => !expected.has(id));
        expect({ who, need, extra: extra.filter((id) => !ownDeep.has(id)) }).toEqual({
          who,
          need,
          extra: [],
        });
        for (const each of made) {
          if (decided.has(each.id)) continue;
          if (each.depth > 0) refusedForBases++;
          if (following.has(each.id)) refusedForKeys++;
        }
      }
    }
    return { refusedForBases, refusedForKeys };
  }

  it("decides every question as the access module does, however deep it is built on others", async () => {
    const { refusedForBases, refusedForKeys } = await decidesAsTheModule();
    expect(Math.max(...made.map((each) => each.depth))).toBeGreaterThan(9);
    expect(refusedForBases).toBeGreaterThan(100);
    // Questions refused for a table they reach through a key are decided in the statement too.
    expect(refusedForKeys).toBeGreaterThan(50);
  });

  it("hides a question whose tables read may be stale from all but its own person, until they are worked out again", async () => {
    const db = world.server.services.db;
    const services = world.server.services;
    // The keys change: a third of them point elsewhere, a third are gone. And some questions
    // that others are built on are saved again.
    const rng = random(23);
    const keyed = rowsOf(
      await db.execute(sql`select f.id::text as id from fields f join tables t on t.id = f.table_id
        where f.name = 'ref' and t.datasource_id = ${world.ids.source}::uuid order by f.id`),
    );
    const targets = rowsOf(
      await db.execute(sql`select schema, name from tables
        where name like 't%' and datasource_id = ${world.ids.source}::uuid`),
    );
    for (const [index, field] of keyed.entries()) {
      if (index % 3 === 0) {
        const target = rng.pick(targets);
        await db.execute(
          sql`update fields set foreign_key = ${JSON.stringify({
            schema: target.schema === null ? null : String(target.schema),
            table: String(target.name),
            column: "id",
            declaredBy: "admin",
          })}::jsonb where id = ${String(field.id)}::uuid`,
        );
      } else if (index % 3 === 1) {
        await db.execute(
          sql`update fields set foreign_key = null where id = ${String(field.id)}::uuid`,
        );
      }
    }
    await db.execute(sql`update data_sources set metadata_generation = metadata_generation + 1
      where id = ${world.ids.source}::uuid`);
    const bases = made.filter((each) => made.some((other) => other.depth === each.depth + 1));
    for (const base of bases.slice(0, 20)) {
      await db.execute(
        sql`update questions set revision = revision + 1 where id = ${base.id}::uuid`,
      );
    }

    let hiddenFromOthers = 0;
    let judgedForTheirOwn = 0;
    for (const { who, checker } of checkers()) {
      const own = await ownWork(checker);
      for (const need of ["view", "query"] as const) {
        const { decided, expected } = await decideQuestions(checker, need);
        const missing = [...expected].filter((id) => !decided.has(id));
        const extra = [...decided].filter((id) => !expected.has(id));
        // Never their own work; what is hidden of everyone else's fails towards hiding.
        expect({ who, need, ownHidden: missing.filter((id) => own.has(id)) }).toEqual({
          who,
          need,
          ownHidden: [],
        });
        expect({
          who,
          need,
          othersLetThrough: extra.filter((id) => !own.has(id)),
        }).toEqual({ who, need, othersLetThrough: [] });
        hiddenFromOthers += missing.length;
        judgedForTheirOwn += extra.filter((id) => own.has(id)).length;
      }
    }
    expect(hiddenFromOthers).toBeGreaterThan(20);
    expect(judgedForTheirOwn).toBeGreaterThan(5);

    // Worked out again, the statement decides as the module does once more.
    expect(await refreshQuestionReads(services, world.ids.source)).toBeGreaterThan(20);
    const { refusedForKeys } = await decidesAsTheModule();
    expect(refusedForKeys).toBeGreaterThan(20);
  });
});
