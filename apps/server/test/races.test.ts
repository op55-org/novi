import {
  AUTO_VISUALIZATION,
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  lit,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { auditEvents, questions, revisions } from "../src/db/schema.ts";
import { TRANSACTION_TRIES } from "../src/db/transactions.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { openGatedDatabase } from "./support/gate.ts";
import { buildWorld } from "./support/world.ts";

/**
 * Two requests interleaved on PGlite: one is held where its transaction
 * begins, after everything it decides before it, while the other runs
 * whole. What the held one writes is decided again against the row it
 * locked.
 */

describe("a question's query, changed while another change waits", () => {
  it("is not written back by someone who may not change it, over a revision they did not read", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      // The seller may edit Sales team and see customers, not query them.
      const plain = world.table("customers");
      const filtered = {
        ...plain,
        stages: [{ filters: [call("!=", [col("name"), lit("Internal test account")])] }],
      };
      const made = await world.admin.ok(questionRoutes.create, {
        body: { name: "Customers", collectionId: world.ids.salesTeam, query: plain },
      });
      const seen = await world.seller.ok(questionRoutes.get, { params: { id: made.id } });
      expect(seen.canEditQuery).toBe(false);
      await world.seller.fails(
        questionRoutes.update,
        { params: { id: made.id }, body: { revision: seen.revision, query: filtered } },
        "forbidden",
      );

      // The seller sends the query as it is, over the revision about to exist.
      const held = gate.hold({ transaction: true });
      const racing = world.seller.call(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision + 1, query: plain },
      });
      await held.reached;
      const narrowed = await world.admin.ok(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, query: filtered },
      });
      held.release();
      const answer = await racing;
      expect(answer.status).toBe(409);
      expect(answer.body).toEqual({
        error: {
          code: "conflict",
          message:
            "Someone changed this question since you opened it. Reload it to see their changes, then make yours again.",
        },
      });
      const after = await world.admin.ok(questionRoutes.get, { params: { id: made.id } });
      expect(after.revision).toBe(narrowed.revision);
      expect(after.query).toEqual(filtered);
      expect(after.updatedBy?.name).toBe("Ada Admin");
    } finally {
      await world.server.stop();
    }
  });

  it("keeps the result columns of the query it holds when a rename waits behind a change of query", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const made = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Orders", collectionId: world.ids.shared, query: world.table("orders") },
      });
      const held = gate.hold({ transaction: true });
      // A rename that sends the query unchanged, as an editor's form does.
      const renaming = world.analyst.call(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision + 1, name: "Customers", query: world.table("orders") },
      });
      await held.reached;
      const changed = await world.admin.ok(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, query: world.table("customers") },
      });
      held.release();
      const answer = await renaming;
      // The query it sent is not the one it would write over: someone changed it.
      expect(answer.status).toBe(409);
      const after = await world.admin.ok(questionRoutes.get, { params: { id: made.id } });
      expect(after.query).toEqual(world.table("customers"));
      expect(changed.revision).toBe(after.revision);
      expect(after.resultColumns.map((column) => column.name)).toEqual(["id", "name"]);
    } finally {
      await world.server.stop();
    }
  });
});

describe("a dashboard's save that waited while another dashboard took the same id", () => {
  it("writes nothing of the other dashboard's, and says to reload", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const mine = await world.seller.ok(dashboardRoutes.create, {
        body: { name: "Seller's", collectionId: world.ids.salesTeam },
      });
      const theirs = await world.analyst.ok(dashboardRoutes.create, {
        body: {
          name: "Analyst's private",
          collectionId: (await world.analyst.me()).user.personalCollectionId,
        },
      });
      const text = (id: string, words: string) => ({
        id,
        tabId: null,
        kind: "text" as const,
        text: words,
        x: 0,
        y: 0,
        w: 4,
        h: 2,
      });
      for (const kind of ["card", "tab"] as const) {
        const taken = newId();
        const sellerRead = await world.seller.ok(dashboardRoutes.get, { params: { id: mine.id } });
        const analystRead = await world.analyst.ok(dashboardRoutes.get, {
          params: { id: theirs.id },
        });
        const held = gate.hold({ transaction: true });
        const saving = world.seller.call(dashboardRoutes.save, {
          params: { id: mine.id },
          body:
            kind === "card"
              ? { ...documentOf(sellerRead), cards: [text(taken, "the seller's text")] }
              : {
                  ...documentOf(sellerRead),
                  tabs: [{ id: taken, name: "Seller's tab" }],
                  cards: [{ ...text(newId(), "x"), tabId: taken }],
                },
        });
        await held.reached;
        const analystSaved = await world.analyst.ok(dashboardRoutes.save, {
          params: { id: theirs.id },
          body:
            kind === "card"
              ? { ...documentOf(analystRead), cards: [text(taken, "the analyst's private note")] }
              : {
                  ...documentOf(analystRead),
                  tabs: [{ id: taken, name: "Private tab" }],
                  cards: [{ ...text(newId(), "y"), tabId: taken }],
                },
        });
        held.release();
        const answer = await saving;
        expect(answer.status).toBe(409);
        expect(JSON.stringify(answer.body)).not.toContain("private");
        const analystNow = await world.analyst.ok(dashboardRoutes.get, {
          params: { id: theirs.id },
        });
        expect(analystNow.cards).toEqual(analystSaved.cards);
        expect(analystNow.tabs).toEqual(analystSaved.tabs);
        const sellerNow = await world.seller.ok(dashboardRoutes.get, { params: { id: mine.id } });
        expect(sellerNow.revision).toBe(sellerRead.revision);
        expect(sellerNow.cards).toEqual(sellerRead.cards);
      }
    } finally {
      await world.server.stop();
    }
  });
});

describe("locks", () => {
  it("are taken in one order: the tree, a dashboard, then its questions", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const board = await world.analyst.ok(dashboardRoutes.create, {
        body: { name: "Board", collectionId: world.ids.shared },
      });
      const own = await addOwnedQuestion(world.analyst, board.id, {
        name: "Own",
        query: world.orders(),
      });
      const order = (statements: string[]) =>
        statements.flatMap((text) => {
          if (/pg_advisory_xact_lock/.test(text)) return ["tree"];
          if (!/for (update|share)/.test(text)) return [];
          const table = /from "([a-z_]+)"/.exec(text)?.[1];
          return table ? [table] : [];
        });
      const recording = gate.record();
      // A save that changes its own question; a change to the question by its own route.
      await world.analyst.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          ...documentOf(own.dashboard),
          questions: own.dashboard.questions.map((question) => ({
            ...question,
            name: "Own, renamed",
          })),
        },
      });
      await world.analyst.fails(
        questionRoutes.update,
        { params: { id: own.id }, body: { revision: 2, name: "x" } },
        "invalid-request",
      );
      const [save, change] = recording.transactions();
      expect(order(save ?? [])).toEqual(["tree", "dashboards", "questions"]);
      expect(order(change ?? [])).toEqual(["tree", "dashboards", "questions"]);
    } finally {
      await world.server.stop();
    }
  });
});

describe("a change the database gives up for another", () => {
  it("runs again from the start, and is made once", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const made = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Orders", collectionId: world.ids.shared, query: world.orders() },
      });
      const givenUp = gate.giveUp({ statement: /^update "questions"/, times: 1, state: "40P01" });
      const renamed = await world.analyst.ok(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, name: "Orders, renamed" },
      });
      expect(givenUp.count()).toBe(1);
      expect(renamed.revision).toBe(made.revision + 1);
      const db = world.server.services.db;
      const events = await db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.entityId, made.id), eq(auditEvents.action, "question.update")));
      expect(events).toHaveLength(1);
      const history = await db
        .select({ revision: revisions.revision })
        .from(revisions)
        .where(eq(revisions.entityId, made.id))
        .orderBy(asc(revisions.revision));
      expect(history.map((row) => row.revision)).toEqual([1, 2]);
    } finally {
      await world.server.stop();
    }
  });

  it("is answered as a moment to try again once it was given up every time", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const made = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Orders", collectionId: world.ids.shared, query: world.orders() },
      });
      const givenUp = gate.giveUp({
        statement: /^update "questions"/,
        times: TRANSACTION_TRIES,
        state: "40001",
      });
      const answer = await world.analyst.call(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, name: "Orders, renamed" },
      });
      expect(givenUp.count()).toBe(TRANSACTION_TRIES);
      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 503,
        body: {
          error: {
            code: "unavailable",
            message: "Someone else was changing the same things at the same moment. Try again.",
          },
        },
      });
      const after = await world.analyst.ok(questionRoutes.get, { params: { id: made.id } });
      expect(after).toMatchObject({ name: "Orders", revision: made.revision });
    } finally {
      await world.server.stop();
    }
  });
});

describe("a change that waited while its place changed", () => {
  it("makes nothing in a collection that went to the trash meanwhile", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      for (const kind of ["collection", "question", "dashboard"] as const) {
        const target = await world.analyst.ok(collectionRoutes.create, {
          body: { name: `Target ${kind}`, parentId: world.ids.shared },
        });
        const held = gate.hold({ transaction: true });
        const making =
          kind === "collection"
            ? world.analyst.call(collectionRoutes.create, {
                body: { name: "Inside", parentId: target.id },
              })
            : kind === "question"
              ? world.analyst.call(questionRoutes.create, {
                  body: { name: "Inside", collectionId: target.id, query: world.orders() },
                })
              : world.analyst.call(dashboardRoutes.create, {
                  body: { name: "Inside", collectionId: target.id },
                });
        await held.reached;
        await world.admin.ok(collectionRoutes.trash, {
          params: { id: target.id },
          body: { revision: target.revision },
        });
        held.release();
        const answer = await making;
        expect({ kind, status: answer.status, body: answer.body }).toEqual({
          kind,
          status: 409,
          body: {
            error: {
              code: "conflict",
              message: "That collection is in the trash. Restore it, or choose another collection.",
            },
          },
        });
        const items = await world.admin.ok(collectionRoutes.items, {
          params: { id: target.id },
        });
        expect(items.items).toEqual([]);
      }
    } finally {
      await world.server.stop();
    }
  });

  it("renames nothing over a move it did not read, and restores nothing over a revision since", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const made = await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Both", parentId: world.ids.shared },
      });
      const held = gate.hold({ transaction: true });
      const renaming = world.analyst.call(collectionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, name: "Renamed" },
      });
      await held.reached;
      const moved = await world.admin.ok(collectionRoutes.move, {
        params: { id: made.id },
        body: { revision: made.revision, parentId: ROOT_COLLECTION_ID },
      });
      held.release();
      expect((await renaming).status).toBe(409);
      const now = await world.admin.ok(collectionRoutes.get, { params: { id: made.id } });
      expect(now).toMatchObject({ name: "Both", parentId: ROOT_COLLECTION_ID });
      expect(now.revision).toBe(moved.revision);

      const question = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Bin me", collectionId: world.ids.shared, query: world.orders() },
      });
      await world.analyst.ok(questionRoutes.trash, {
        params: { id: question.id },
        body: { revision: question.revision },
      });
      await world.analyst.fails(
        questionRoutes.restore,
        { params: { id: question.id }, body: { revision: question.revision } },
        "conflict",
      );
    } finally {
      await world.server.stop();
    }
  });
});

describe("a dashboard's save that fails partway", () => {
  it("leaves nothing of itself, and logs neither the document nor its question", async () => {
    const world = await buildWorld();
    try {
      const board = await world.analyst.ok(dashboardRoutes.create, {
        body: { name: "Board", collectionId: world.ids.shared },
      });
      // The snapshot the save will write last is there already, so its insert fails.
      await world.server.services.db.execute(sql`
        insert into revisions (id, entity_type, entity_id, revision, snapshot, created_at)
        values (gen_random_uuid(), 'dashboard', ${board.id}::uuid, ${board.revision + 1},
          '{"marker":"KEPT-OUT-OF-LOGS"}'::jsonb, now())`);
      const before = world.server.logs.lines.length;
      const own = newId();
      const answer = await world.analyst.call(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          ...documentOf(board),
          name: "Board KEPT-OUT-OF-LOGS",
          cards: [
            { id: newId(), tabId: null, kind: "question", questionId: own, x: 0, y: 0, w: 4, h: 4 },
          ],
          questions: [
            {
              id: own,
              name: "Own KEPT-OUT-OF-LOGS",
              description: null,
              query: world.native("select 'KEPT-OUT-OF-LOGS'"),
              visualization: AUTO_VISUALIZATION,
            },
          ],
        },
      });
      expect(answer.status).toBe(500);
      const made = await world.server.services.db
        .select({ id: questions.id })
        .from(questions)
        .where(eq(questions.id, own));
      expect(made).toEqual([]);
      const now = await world.analyst.ok(dashboardRoutes.get, { params: { id: board.id } });
      expect(now).toMatchObject({ name: "Board", revision: board.revision, cards: [] });
      const events = await world.server.services.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.entityId, board.id), eq(auditEvents.action, "dashboard.update")));
      expect(events).toEqual([]);
      const lines = world.server.logs.lines.slice(before).map((line) => JSON.stringify(line));
      expect(lines.some((line) => line.includes("KEPT-OUT-OF-LOGS"))).toBe(false);
      expect(lines.some((line) => line.includes("revisions_entity_revision_key"))).toBe(true);
    } finally {
      await world.server.stop();
    }
  });
});
