import {
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  metadataRoutes,
  nameSortKey,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  type StructuredQuery,
  searchRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { namedReads } from "../src/db/question-reads.ts";
import {
  contentGrants,
  dataGrants,
  dataSources,
  groups,
  questions,
  tables,
} from "../src/db/schema.ts";
import {
  type Counted,
  type CountedDatabase,
  openCountedDatabase,
} from "./support/counted-database.ts";
import { documentOf } from "./support/dashboards.ts";
import { insertCollections } from "./support/rows.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What it costs to decide many questions at once: three hundred, each on a
 * table of its own, in a data source of as many tables. What a list or a
 * read of several asks the database does not grow with how many questions
 * it decides, and no list goes over the tables Novi knows once for each
 * question it passes.
 */

const MANY = 300;

let counted: CountedDatabase;
let world: World;
/** Questions in Shared, each on its own table, which everyone may see and the analyst may build on. */
let made: string[];

beforeAll(async () => {
  counted = await openCountedDatabase();
  world = await buildWorld({ database: counted.database });
  const db = world.server.services.db;
  const at = world.server.clock.now();
  const [table] = await db.select().from(tables).where(eq(tables.id, world.ids.orders));
  const [template] = await db
    .select()
    .from(questions)
    .where(eq(questions.id, world.ids.ordersQuestion));
  if (!table || !template) throw new Error("Nothing to copy.");
  const numbers = Array.from({ length: MANY }, (_, index) => index + 1);
  await db.insert(tables).values(
    numbers.map((n) => ({
      ...table,
      id: newId(),
      schema: `area_${n % 8}`,
      name: `ledger_${n}`,
      displayName: `Ledger ${n}`,
    })),
  );
  const rows = numbers.map((n) => {
    const name = `Entries of ledger ${n}`;
    const query: StructuredQuery = {
      ...world.orders(),
      source: { type: "table", schema: `area_${n % 8}`, table: `ledger_${n}` },
    };
    return {
      ...template,
      ...namedReads(query),
      id: newId(),
      name,
      sortKey: nameSortKey(name),
      query,
    };
  });
  await db.insert(questions).values(rows.map((row) => ({ ...row, createdAt: at, updatedAt: at })));
  made = rows.map((row) => row.id);
});
afterAll(() => world.server.stop());

/** A query that reads all a question gives. */
const builtOn = (questionId: string): StructuredQuery => ({
  ...world.orders(),
  source: { type: "question", questionId },
});

/** A question of the administrator's saved as a row, `depth` steps above its tables. */
async function addQuestion(
  name: string,
  query: Query,
  place: { collectionId: string; depth?: number },
): Promise<string> {
  const { db } = world.server.services;
  const [template] = await db
    .select()
    .from(questions)
    .where(eq(questions.id, world.ids.ordersQuestion));
  if (!template) throw new Error("Nothing to copy.");
  const row = { ...template, ...namedReads(query), id: newId(), name, sortKey: nameSortKey(name) };
  await db.insert(questions).values({ ...row, depth: 1, ...place, query });
  return row.id;
}

/** The statements a piece of work ran that read a table of Novi's own first. */
const read = (work: Counted, table: string) => work.byTable[table]?.statements ?? 0;

describe("what deciding many questions reads", () => {
  it("goes over the tables Novi knows once for a list, not once for each question", async () => {
    // Every one of the questions holds the word, and is decided before they are ranked.
    const found = await counted.measure(() =>
      world.viewer.ok(searchRoutes.search, { query: { q: "ledger", limit: 50 } }),
    );
    expect(found.value.items).toHaveLength(50);
    const list = found.queries.find((query) => /from "questions"/.test(query.text));
    if (!list) throw new Error("The search read no questions.");
    expect(list.text).toMatch(/jsonb_to_recordset/);
    // A few steps go over each question and each table once; one over every table for
    // each question would be MANY times MANY.
    expect(await counted.rowsGoneOver(list)).toBeLessThan(10 * MANY);
  });

  it("reads a data source once, and its tables together, for a part of a collection", async () => {
    const few = await counted.measure(() =>
      world.viewer.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 5 },
      }),
    );
    const many = await counted.measure(() =>
      world.viewer.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 100 },
      }),
    );
    expect(many.value.items).toHaveLength(100);
    expect(read(many, "data_sources")).toBeLessThanOrEqual(1);
    expect(read(many, "fields")).toBeLessThanOrEqual(1);
    expect(many.statements).toBeLessThanOrEqual(few.statements + 1);
  });

  it("reads a data source once, and its tables together, for the questions a builder offers", async () => {
    const offered = (limit: number) =>
      counted.measure(() =>
        world.analyst.ok(metadataRoutes.questions, {
          params: { id: world.ids.source },
          query: { limit },
        }),
      );
    const few = await offered(5);
    const many = await offered(100);
    expect(many.value.questions).toHaveLength(100);
    expect(read(many, "fields")).toBeLessThanOrEqual(1);
    expect(many.statements).toBeLessThanOrEqual(few.statements + 1);
  });

  it("reads several questions with as many statements as one", async () => {
    const reading = (ids: string[]) =>
      counted.measure(() => world.viewer.ok(questionRoutes.read, { body: { ids } }));
    const one = await reading(made.slice(0, 1));
    const many = await reading(made.slice(0, 24));
    expect(many.value.questions).toHaveLength(24);
    expect(many.statements).toBe(one.statements);
  });

  it("reads the questions that those of a page are built on together, a step at a time", async () => {
    const { db } = world.server.services;
    const [between, page] = ["Steps", "Pages"].map((name) => ({
      id: newId(),
      parentId: world.ids.shared,
      personalOwnerId: null,
      name,
    }));
    if (!between || !page) throw new Error("There are two collections.");
    await insertCollections(db, [between, page], world.server.clock.now());
    for (const [index, id] of made.slice(0, 40).entries()) {
      const step = await addQuestion(`Step ${index}`, builtOn(id), { collectionId: between.id });
      const place = { collectionId: page.id, depth: 2 };
      await addQuestion(`Built ${index}`, builtOn(step), place);
    }
    const part = (limit: number) =>
      counted.measure(() =>
        world.viewer.ok(collectionRoutes.items, { params: { id: page.id }, query: { limit } }),
      );
    const few = await part(4);
    const many = await part(40);
    expect(few.value.items).toHaveLength(4);
    expect(many.value.items).toHaveLength(40);
    expect(read(many, "fields")).toBe(1);
    // The page's own, and one for each of the two steps under them.
    expect(read(many, "questions")).toBe(read(few, "questions"));
    expect(many.statements).toBeLessThanOrEqual(few.statements + 1);
  });
});

describe("a dashboard whose cards each read a table of their own", () => {
  /** A dashboard in Shared of `count` cards, each on another of the questions made. */
  const board = async (count: number) => {
    const empty = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: `Ledgers, ${count}`, collectionId: world.ids.shared },
    });
    const cards = made.slice(0, count).map((questionId, index) => ({
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId,
      x: 0,
      y: index * 4,
      w: 6,
      h: 4,
    }));
    const params = { id: empty.id };
    await world.analyst.ok(dashboardRoutes.save, {
      params,
      body: { ...documentOf(empty), cards },
    });
    return params;
  };

  it("opens, and says who could see it elsewhere, with the tables read together", async () => {
    const one = await board(1);
    const many = await board(24);
    const open = (params: { id: string }) =>
      counted.measure(() => world.viewer.ok(dashboardRoutes.get, { params }));
    const preview = (params: { id: string }) =>
      counted.measure(() =>
        world.admin.ok(dashboardRoutes.movePreview, { params, query: { to: world.ids.finance } }),
      );
    const opened = await open(many);
    expect(opened.value.cards).toHaveLength(24);
    expect(
      opened.value.cards.every((card) => card.kind === "question" && card.question.available),
    ).toBe(true);
    expect(opened.statements).toBeLessThanOrEqual((await open(one)).statements);
    expect((await preview(many)).statements).toBeLessThanOrEqual((await preview(one)).statements);
  });
});

describe("who can open a collection", () => {
  it("is said from the grants on its path, not from everyone's on every collection", async () => {
    const db = world.server.services.db;
    const others = Array.from({ length: 200 }, (_, index) => ({
      id: newId(),
      parentId: world.ids.finance,
      personalOwnerId: null,
      name: `Closed ${index}`,
    }));
    await insertCollections(db, others, world.server.clock.now());
    await db.insert(contentGrants).values(
      others.map(({ id }) => ({
        groupId: world.ids.sales,
        collectionId: id,
        level: "none" as const,
      })),
    );
    const opened = await counted.measure(() =>
      world.admin.ok(collectionRoutes.get, { params: { id: world.ids.salesTeam } }),
    );
    expect(opened.value.audience).toMatchObject({
      kind: "groups",
      groups: [{ name: "Analysts" }, { name: "Sales" }],
    });
    // The root's two grants and its own two, read with the path.
    const grants = opened.queries.filter((query) => query.text.includes("content_grants"));
    expect(grants.map((query) => query.rows)).toEqual([4]);
  });
});

describe("several questions read together", () => {
  it("answer as each read alone does, refusals and what may be done included", async () => {
    const gone = newId();
    const ids = [
      made[0] ?? "",
      world.ids.salariesQuestion,
      world.ids.nativeQuestion,
      gone,
      world.ids.financeQuestion,
      world.ids.viaQuestion,
      made[1] ?? "",
    ];
    for (const person of [world.admin, world.analyst, world.seller, world.viewer]) {
      const together = await person.ok(questionRoutes.read, { body: { ids } });
      const alone = [];
      for (const id of ids) {
        const answer = await person.call(questionRoutes.get, { params: { id } });
        alone.push(
          answer.status === 200 ? { question: answer.body } : { id, ...(answer.body as object) },
        );
      }
      expect(together.questions).toEqual(alone);
    }
  });

  it("are refused to whoever may not see all that they are built on, whatever is read with them", async () => {
    const { ids, server } = world;
    const place = { collectionId: ids.shared };
    const on = (id: string) => addQuestion(`On ${id}`, builtOn(id), place);
    const newer = await addQuestion("Of a newer version", world.orders(), { ...place, depth: 0 });
    await server.services.db.execute(
      sql`update questions set query = jsonb_set(query, '{version}', '2') where id = ${newer}::uuid`,
    );
    const onFinance = await on(ids.financeQuestion);
    const asked = {
      "a table of everyone's": await on(made[0] ?? ""),
      "a table under a row policy": await on(ids.ordersQuestion),
      "a table of the analysts'": await on(ids.salariesQuestion),
      "SQL, which needs the whole data source": await on(ids.nativeQuestion),
      "a question where few may see it": onFinance,
      "one built on that": await addQuestion("Two up", builtOn(onFinance), { ...place, depth: 2 }),
      "one of a newer version": await on(newer),
      "one that is gone": await on(newId()),
    };
    const seen = async (person: World["viewer"]) => {
      const body = { ids: Object.values(asked) };
      const answer = await person.ok(questionRoutes.read, { body });
      for (const each of answer.questions) {
        if ("error" in each) expect(each.error.code).toBe("forbidden");
      }
      return Object.keys(asked).filter((_, index) => {
        const each = answer.questions[index];
        return each !== undefined && "question" in each;
      });
    };
    const everyones = ["a table of everyone's", "a table under a row policy"];
    expect(await seen(world.admin)).toEqual(Object.keys(asked));
    expect(await seen(world.analyst)).toEqual(Object.keys(asked).slice(0, 6));
    expect(await seen(world.seller)).toEqual(everyones);
    expect(await seen(world.viewer)).toEqual(everyones);
  });

  it("cost the same when one is missing, hidden, or hidden and saved by a newer version", async () => {
    const newer = await world.admin.ok(questionRoutes.create, {
      body: { name: "Newer", collectionId: world.ids.finance, query: world.orders() },
    });
    await world.server.services.db.execute(
      sql`update questions set query = jsonb_set(query, '{version}', '2') where id = ${newer.id}::uuid`,
    );
    const seen = made.slice(0, 23);
    const reading = (last: string) =>
      counted.measure(() =>
        world.viewer.ok(questionRoutes.read, { body: { ids: [...seen, last] } }),
      );
    const all = await reading(made[23] ?? "");
    for (const last of [newId(), world.ids.financeQuestion, newer.id]) {
      const read = await reading(last);
      expect(read.value.questions.map((each) => "question" in each)).toEqual([
        ...seen.map(() => true),
        false,
      ]);
      expect(read.value.questions.at(-1)).toMatchObject({ id: last, error: { code: "not-found" } });
      expect(read.statements).toBe(all.statements);
    }
  });

  it("are the ones their ids name however those are spelled, in the order and as often as asked", async () => {
    const [first = "", second = ""] = made;
    const loud = first.toUpperCase();
    const alone = await world.viewer.ok(questionRoutes.get, { params: { id: loud } });
    expect(alone.id).toBe(first);
    const ids = [loud, second, first, world.ids.financeQuestion.toUpperCase(), loud];
    const together = await world.viewer.ok(questionRoutes.read, { body: { ids } });
    expect(
      together.questions.map((each) => ("question" in each ? each.question.id : each.id)),
    ).toEqual([first, second, first, world.ids.financeQuestion, first]);
  });

  it("are decided for whoever asks, at the same moment as someone else", async () => {
    const ids = [world.ids.salariesQuestion, world.ids.financeQuestion, made[0] ?? ""];
    const seen = async (person: World["viewer"]) =>
      (await person.ok(questionRoutes.read, { body: { ids } })).questions.map(
        (each) => "question" in each,
      );
    const answers = await Promise.all([
      seen(world.admin),
      seen(world.viewer),
      seen(world.analyst),
      seen(world.viewer),
    ]);
    expect(answers).toEqual([
      [true, true, true],
      [false, false, true],
      [true, true, true],
      [false, false, true],
    ]);
  });

  it("leave a person's recent items as they are, which opening one alone adds to", async () => {
    const recent = async () =>
      (await world.viewer.ok(searchRoutes.recents, {})).items.map((item) => item.id);
    world.server.clock.advance(1000);
    await world.viewer.ok(dashboardRoutes.get, { params: { id: world.ids.dashboard } });
    const before = await recent();
    expect(before[0]).toBe(world.ids.dashboard);

    // As its page does for its cards: more questions than there are recent items.
    world.server.clock.advance(1000);
    const cards = made.slice(0, 24);
    const read = await world.viewer.ok(questionRoutes.read, { body: { ids: cards } });
    expect(read.questions.every((each) => "question" in each)).toBe(true);
    expect(await recent()).toEqual(before);

    world.server.clock.advance(1000);
    await world.viewer.ok(questionRoutes.get, { params: { id: made[5] ?? "" } });
    expect((await recent()).slice(0, 2)).toEqual([made[5], world.ids.dashboard]);
  });

  it("are refused by the next request once a grant is taken away", async () => {
    const { financeQuestion, shared } = world.ids;
    const place = { collectionId: shared };
    const built = await addQuestion("On what is taken away", builtOn(financeQuestion), place);
    const reading = () =>
      world.analyst.ok(questionRoutes.read, { body: { ids: [financeQuestion, built] } });
    expect((await reading()).questions.map((each) => "question" in each)).toEqual([true, true]);
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: content.grants.map((grant) =>
          grant.groupId === world.ids.analysts && grant.collectionId === world.ids.finance
            ? { ...grant, level: "none" as const }
            : grant,
        ),
      },
    });
    expect((await reading()).questions).toEqual([
      {
        id: world.ids.financeQuestion,
        error: {
          code: "not-found",
          message: "There is no such question, or you do not have access to it.",
        },
      },
      { id: built, error: { code: "forbidden", message: expect.stringContaining("the data") } },
    ]);
  });
});

describe("many data sources", () => {
  it("cost a list the grants of all of them in one statement, not one each", async () => {
    const db = world.server.services.db;
    const [shop] = await db.select().from(dataSources).where(eq(dataSources.id, world.ids.source));
    if (!shop) throw new Error("No data source to copy.");
    const others = Array.from({ length: 20 }, (_, index) => ({
      ...shop,
      id: newId(),
      name: `Shop ${index + 1}`,
    }));
    await db.insert(dataSources).values(others);
    // Everyone reads all of them but the last two.
    await db.insert(dataGrants).values(
      others.slice(0, 18).map(({ id }) => ({
        id: newId(),
        groupId: EVERYONE_GROUP_ID,
        datasourceId: id,
        scope: "source" as const,
        level: "view" as const,
      })),
    );
    const listed = await counted.measure(() => world.viewer.ok(datasourceRoutes.list, {}));
    expect(listed.value.datasources.map((source) => source.name).toSorted()).toEqual(
      ["Shop", ...others.slice(0, 18).map((source) => source.name)].toSorted(),
    );
    expect(read(listed, "data_grants")).toBe(1);

    const found = await counted.measure(() =>
      world.viewer.ok(searchRoutes.search, { query: { q: "ledger", limit: 5 } }),
    );
    expect(found.value.items).toHaveLength(5);
    expect(read(found, "data_grants")).toBe(1);
  });
});

describe("what one person may do with each table", () => {
  it("is worked out from their own groups' grants, not every group's", async () => {
    const db = world.server.services.db;
    const explain = () =>
      counted.measure(() =>
        world.admin.ok(permissionRoutes.explain, {
          params: { id: world.ids.source, userId: world.ids.seller },
        }),
      );
    const before = await explain();
    expect(before.value.tables.length).toBeGreaterThan(MANY);

    const at = world.server.clock.now();
    const teams = Array.from({ length: 40 }, (_, n) => ({
      id: newId(),
      name: `Team ${n}`,
      createdAt: at,
      updatedAt: at,
    }));
    await db.insert(groups).values(teams);
    await db.insert(dataGrants).values(
      teams.map(({ id }) => ({
        id: newId(),
        groupId: id,
        datasourceId: world.ids.source,
        scope: "table" as const,
        tableId: world.ids.salaries,
        level: "query" as const,
      })),
    );
    const after = await explain();
    expect(after.value).toEqual(before.value);
    expect(after.byTable.data_grants).toEqual(before.byTable.data_grants);
  });
});
