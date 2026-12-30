import {
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  lit,
  metadataRoutes,
  newId,
  permissionRoutes,
  questionRoutes,
  runRoutes,
  searchRoutes,
  subscriptionRoutes,
  trashRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import type { DatabaseHandle } from "../src/db/database.ts";
import { openEmbeddedDatabase } from "../src/db/embedded.ts";
import {
  collections,
  dashboards,
  questions,
  recentViews,
  subscriptions,
} from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { scopeFor } from "../src/pipeline/scope.ts";
import { type Between, betweenStatements } from "./support/between.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./support/postgres.ts";
import { runEvents } from "./support/sample-world.ts";
import { changePerson } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Access that changes while something is read. Each change is committed
 * between two statements of one request, right after it read the grants it
 * decides on: access is taken away, and then something is made. Whoever
 * lost the access never sees what was made, whatever the request had read.
 */

const MARKER = "Made after";

/** The grants of the person's groups being read to decide on, not when they are asked for again. */
const READS_DATA_GRANTS = /^select ".* from "data_grants"/s;
const READS_CONTENT_GRANTS = /^select ".* from "content_grants"/s;
/** Where the dashboards of questions are being read. */
const READS_DASHBOARDS = /^select ".* from "dashboards"/s;

interface Opened {
  database: DatabaseHandle;
  drop(): Promise<void>;
}

const DATABASES: { on: string; there: boolean; open(): Promise<Opened> }[] = [
  {
    on: "on PGlite",
    there: true,
    open: async () => ({ database: await openEmbeddedDatabase(null), drop: async () => {} }),
  },
  {
    on: ON_REAL_SESSIONS,
    there: hasPostgres,
    open: async () => {
      const fresh = await freshDatabase();
      return { database: await fresh.open({ poolSize: 10 }), drop: () => fresh.drop() };
    },
  },
];

for (const { on, there, open } of DATABASES) {
  describe.skipIf(!there)(`access taken away while something is read, ${on}`, () => {
    let world: World;
    let opened: Opened;
    let staged: Between | null = null;
    /** The grants as the world has them. */
    let data: Awaited<ReturnType<typeof dataGrants>>;
    let content: Awaited<ReturnType<typeof contentGrants>>;

    const dataGrants = () =>
      world.admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });
    const contentGrants = () => world.admin.ok(permissionRoutes.content, {});
    const setData = async (grants: typeof data.grants) =>
      world.admin.ok(permissionRoutes.replaceData, {
        params: { id: world.ids.source },
        body: { grants, revision: (await dataGrants()).revision },
      });
    const setContent = async (grants: typeof content.grants) =>
      world.admin.ok(permissionRoutes.replaceContent, {
        body: { grants, revision: (await contentGrants()).revision },
      });
    const notEveryones = <T extends { groupId: string }>(grants: readonly T[]) =>
      grants.filter((grant) => grant.groupId !== EVERYONE_GROUP_ID);
    const makeQuestion = (name = MARKER) =>
      world.admin.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query: world.orders() },
      });
    const between = (statement: RegExp, ...changes: (() => Promise<unknown>)[]) => {
      staged = betweenStatements(world.server.services.db, statement, changes);
      return staged;
    };

    beforeAll(async () => {
      opened = await open();
      world = await buildWorld({ database: opened.database });
      data = await dataGrants();
      content = await contentGrants();
    });
    afterEach(async () => {
      staged?.stop();
      staged = null;
      await setData(data.grants);
      await setContent(content.grants);
    });
    afterAll(async () => {
      await world.server.stop();
      await opened.drop();
    });

    /** Everyone loses the data source, then a question on it is made. */
    const loseDataThenMake = async () => {
      await setData(notEveryones(data.grants));
      await makeQuestion();
    };

    it("shows nothing made since in a search", async () => {
      const change = between(READS_DATA_GRANTS, loseDataThenMake);
      const found = await world.viewer.ok(searchRoutes.search, { query: { q: MARKER } });
      expect(change.made()).toBe(1);
      expect(found.items).toEqual([]);
    });

    it("shows nothing made since among a collection's items", async () => {
      const change = between(READS_DATA_GRANTS, loseDataThenMake);
      const held = await world.viewer.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 100 },
      });
      expect(change.made()).toBe(1);
      expect(held.items.map((item) => item.name)).not.toContain(MARKER);
      expect(held.items.filter((item) => item.type === "question")).toEqual([]);
    });

    it("shows nothing put in the trash since", async () => {
      const change = between(READS_DATA_GRANTS, async () => {
        await setData([]);
        const made = await makeQuestion();
        await world.admin.ok(questionRoutes.trash, {
          params: { id: made.id },
          body: { revision: made.revision },
        });
      });
      const trash = await world.analyst.ok(trashRoutes.list, { query: {} });
      expect(change.made()).toBe(1);
      expect(trash.items.map((item) => item.name)).not.toContain(MARKER);
    });

    it("gives none of a source it no longer has: neither what to build on nor its tables", async () => {
      const source = { params: { id: world.ids.source }, query: {} };
      for (const ask of [
        () => world.analyst.call(metadataRoutes.questions, source),
        () => world.analyst.call(metadataRoutes.tableList, source),
      ]) {
        const change = between(READS_DATA_GRANTS, async () => {
          await setData([]);
          await makeQuestion();
        });
        const answer = await ask();
        change.stop();
        expect(change.made()).toBe(1);
        expect(answer.status).toBe(404);
        await setData(data.grants);
      }
    });

    it("shows a subscription's item by no name it was given since", async () => {
      const { db, clock } = world.server.services;
      const question = await makeQuestion("Subscribed to");
      const id = newId();
      await db.insert(subscriptions).values({
        id,
        ownerId: (await world.admin.me()).user.id,
        zone: "UTC",
        settledAt: clock.now(),
        nextAt: new Date(clock.now().getTime() + 86_400_000),
        spec: {
          version: 1,
          item: { kind: "question", id: question.id },
          channel: "email",
          tabId: null,
          parameters: {},
          people: [world.ids.viewer],
          groups: [],
          csv: false,
          schedule: { frequency: "hourly", minute: 5 },
        },
      });
      const list = async () =>
        (await world.viewer.ok(subscriptionRoutes.list, { query: {} })).subscriptions;
      try {
        expect((await list()).map((each) => each.name)).toEqual(["Subscribed to"]);
        const change = between(READS_DATA_GRANTS, async () => {
          await setData(notEveryones(data.grants));
          await world.admin.ok(questionRoutes.update, {
            params: { id: question.id },
            body: { revision: question.revision, name: MARKER },
          });
        });
        const after = await list();
        expect(change.made()).toBe(1);
        expect(after).toEqual([]);
      } finally {
        await db.delete(subscriptions).where(eq(subscriptions.id, id));
      }
    });

    it("shows nothing by a name given since among recent items, however far back it is", async () => {
      const { db } = world.server.services;
      const userId = (await world.viewer.me()).user.id;
      const last = await makeQuestion("Opened first");
      const [row] = await db.select().from(questions).where(eq(questions.id, last.id));
      if (!row) throw new Error("Nothing to copy.");
      const archivedAt = world.server.clock.now();
      const gone = Array.from({ length: 30 }, () => ({
        ...row,
        id: newId(),
        name: "Gone",
        archivedAt,
      }));
      await db.insert(questions).values(gone);
      const views = [...gone, last].map(({ id }, n) => ({
        userId,
        entityType: "question" as const,
        entityId: id,
        viewedAt: new Date(world.server.clock.now().getTime() - n * 1000),
      }));
      await db.insert(recentViews).values(views);
      const recent = async () =>
        (await world.viewer.ok(searchRoutes.recents, {})).items.map((item) => item.name);
      expect(await recent()).toEqual(["Opened first"]);
      const change = between(READS_DATA_GRANTS, async () => {
        await setData(notEveryones(data.grants));
        await db.update(questions).set({ name: MARKER }).where(eq(questions.id, last.id));
      });
      expect(await recent()).toEqual([]);
      expect(change.made()).toBe(1);
    });

    it("shows no collection made since in the tree", async () => {
      const change = between(READS_CONTENT_GRANTS, async () => {
        await setContent(notEveryones(content.grants));
        await world.admin.ok(collectionRoutes.create, {
          body: { name: MARKER, parentId: world.ids.shared },
        });
      });
      const answer = await world.viewer.call(collectionRoutes.children, {
        params: { id: world.ids.shared },
        query: {},
      });
      expect(change.made()).toBe(1);
      expect(answer.status).toBe(404);
    });

    it("shows no card put on a dashboard since", async () => {
      const params = { id: world.ids.dashboard };
      const change = between(READS_CONTENT_GRANTS, async () => {
        await setContent(notEveryones(content.grants));
        const document = documentOf(await world.admin.ok(dashboardRoutes.get, { params }));
        const card = { id: newId(), tabId: null, x: 0, y: 40, w: 6, h: 2 };
        await world.admin.ok(dashboardRoutes.save, {
          params,
          body: {
            ...document,
            cards: [...document.cards, { ...card, kind: "text", text: MARKER }],
          },
        });
      });
      const answer = await world.viewer.call(dashboardRoutes.get, { params });
      expect(change.made()).toBe(1);
      expect(answer.status).toBe(404);
    });

    it("shows no question of a dashboard's on data lost since", async () => {
      const params = { id: world.ids.dashboard };
      const change = between(READS_DATA_GRANTS, () => setData(notEveryones(data.grants)));
      const opened = await world.viewer.ok(dashboardRoutes.get, { params });
      expect(change.made()).toBe(1);
      const shown = opened.cards.flatMap((card) =>
        card.kind === "question" ? [card.question] : [],
      );
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.filter((question) => question.available)).toEqual([]);
    });

    it("refuses, to be asked again, when access moves on the second try too", async () => {
      const change = between(
        READS_DATA_GRANTS,
        () => setData(notEveryones(data.grants)),
        () => setData(data.grants),
      );
      const asked = { query: { q: "Orders" } };
      const answer = await world.viewer.call(searchRoutes.search, asked);
      expect(change.made()).toBe(2);
      expect(answer).toMatchObject({ status: 503, body: { error: { code: "unavailable" } } });
      // Access stands still again.
      const names = (await world.viewer.ok(searchRoutes.search, asked)).items.map((i) => i.name);
      expect(names).toContain("Orders by region");
    });

    it("answers someone put in a group meanwhile as one of it", async () => {
      const join = (groupIds: string[]) =>
        changePerson(world.admin, world.ids.viewer, { groupIds });
      const asked = { query: { q: "Revenue" } };
      expect((await world.viewer.ok(searchRoutes.search, asked)).items).toEqual([]);
      const change = between(READS_DATA_GRANTS, () => join([world.ids.analysts]));
      try {
        const found = await world.viewer.ok(searchRoutes.search, asked);
        expect(change.made()).toBe(1);
        expect(found.items.map((item) => item.id)).toEqual([world.ids.financeQuestion]);
      } finally {
        await join([]);
      }
    });

    it("finds each thing a decision rests on when it changed, and nothing when none did", async () => {
      const { services } = world.server;
      const { ids, admin } = world;
      const checkerNow = async () => {
        const seller = await loadUserSubject(services.db, ids.seller, null);
        if (!seller) throw new Error("There is no seller.");
        return accessFor(services, seller);
      };
      const { parentId } = await admin.ok(collectionRoutes.get, { params: { id: ids.finance } });
      const put = (set: Partial<typeof collections.$inferInsert>) =>
        services.db.update(collections).set(set).where(eq(collections.id, ids.finance));
      const join = (groupIds: string[]) => changePerson(admin, ids.seller, { groupIds });
      const refusedTable = {
        groupId: EVERYONE_GROUP_ID,
        datasourceId: ids.source,
        scope: { kind: "table" as const, tableId: ids.customers },
        level: "none" as const,
      };
      const otherPolicy = data.grants.map((grant) =>
        grant.rowPolicy ? { ...grant, rowPolicy: call("=", [col("region"), lit("EU")]) } : grant,
      );
      type Step = () => Promise<unknown>;
      const ofData: [what: string, change: Step][] = [
        ["the last grants on a source", () => setData([])],
        ["an exception made", () => setData([...data.grants, refusedTable])],
        ["a row policy", () => setData(otherPolicy)],
      ];
      const restore: Step = () => setData(data.grants);
      const changes: [what: string, change: Step, undo: Step][] = [
        ...ofData.map(([what, change]): [string, Step, Step] => [what, change, restore]),
        [
          "a grant on a collection",
          () => setContent(notEveryones(content.grants)),
          () => setContent(content.grants),
        ],
        ["a group joined", () => join([ids.sales, ids.analysts]), () => join([ids.sales])],
        ["a group left", () => join([]), () => join([ids.sales])],
        ["a move", () => put({ parentId: ids.shared }), () => put({ parentId })],
        ["the trash", () => put({ archivedAt: new Date(0) }), () => put({ archivedAt: null })],
        [
          "the person's own account",
          () => changePerson(admin, ids.seller, { active: false }),
          () => changePerson(admin, ids.seller, { active: true }),
        ],
      ];
      for (const [what, change, undo] of changes) {
        const checker = await checkerNow();
        await checker.dataReach("view");
        await checker.collectionLevels([ids.finance]);
        expect(await checker.stands(), what).toBe(true);
        await change();
        expect(await checker.stands(), what).toBe(false);
        await undo();
        expect(await checker.stands(), `${what}, undone`).toBe(true);
      }
      // One source read first and all of them after the change: the two readings do not agree.
      for (const [what, change] of ofData) {
        const checker = await checkerNow();
        await checker.dataGrants(ids.source);
        await change();
        await checker.dataReach("view");
        expect(await checker.stands(), `${what}, between two readings`).toBe(false);
        await restore();
      }
    });

    it("decides a dashboard's own question by where the dashboard is when it is asked", async () => {
      const { services } = world.server;
      const viewer = await loadUserSubject(services.db, world.ids.viewer, null);
      if (!viewer) throw new Error("There is no viewer.");
      const own = await addOwnedQuestion(world.admin, world.ids.dashboard, {
        name: "The dashboard's own",
        query: world.orders(),
      });
      const move = (collectionId: string) =>
        services.db
          .update(dashboards)
          .set({ collectionId })
          .where(eq(dashboards.id, world.ids.dashboard));
      /** Whether a run of it is refused as a question the viewer may not see. */
      const refused = async () => {
        const run = { params: { id: own.id }, body: {} };
        const events = await runEvents(world.viewer, runRoutes.question, run);
        return events.some((event) => event.type === "error" && event.error.code === "not-found");
      };
      expect(await refused()).toBe(false);
      try {
        // Read with others and then asked for, as a run's cards are.
        const scope = scopeFor(services, accessFor(services, viewer));
        await scope.loadQuestions([own.id]);
        const row = await scope.question(own.id);
        if (!row) throw new Error("There is no such question.");
        await move(world.ids.finance);
        expect(await scope.canViewQuestion(row)).toBe(false);

        // Moved while a run reads where the question is, before it is first decided.
        await move(world.ids.shared);
        const change = between(READS_DASHBOARDS, () => move(world.ids.finance));
        expect(await refused()).toBe(true);
        expect(change.made()).toBe(1);
      } finally {
        await move(world.ids.shared);
      }
    });

    it("says who can open a collection from one moment, whatever was said before", async () => {
      const { services } = world.server;
      const viewer = await loadUserSubject(services.db, world.ids.viewer, null);
      if (!viewer) throw new Error("There is no viewer.");
      const checker = accessFor(services, viewer);
      expect(await checker.collectionAudience(world.ids.shared)).toEqual({ kind: "everyone" });
      // What lets Everyone into the root goes with what kept them out of Finance.
      await setContent(notEveryones(content.grants));
      expect(await checker.collectionAudience(world.ids.finance)).toMatchObject({
        kind: "groups",
        groups: [{ name: "Analysts" }],
      });
      expect(await checker.openers(world.ids.finance)).toEqual({
        kind: "groups",
        groupIds: [world.ids.analysts],
      });
    });
  });
}
