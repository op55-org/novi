import {
  type AuditAction,
  activityRoutes,
  collectionRoutes,
  dashboardRoutes,
  draftRoutes,
  EVERYONE_GROUP_ID,
  idSchema,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  subscriptionRoutes,
  tokenRoutes,
  trashRoutes,
  userRoutes,
} from "@novi/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/database.ts";
import {
  accessTokens,
  auditEvents,
  dashboardCards,
  dashboards,
  dashboardTabs,
  dataSources,
  deliveries,
  drafts,
  jobs,
  publicLinks,
  queryExecutions,
  questions,
  revisions,
  sendings,
  storedResultChunks,
  storedResults,
  subscriptions,
  users,
} from "../src/db/schema.ts";
import { verifyAccessToken } from "../src/identity/access-tokens.ts";
import { writeTrashPlace } from "../src/services/settings.ts";
import { HERE, makeToken, turnOnAgents } from "./support/agents.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import {
  allowedApp,
  confirmDeletion,
  DATABASES,
  deleteForGood,
  draft,
  type Kind,
  previewOf,
  showOn,
  subscribe,
  takeOff,
  trash,
} from "./support/deletions.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import { changePerson, revisionOf, type TestClient } from "./support/server.ts";
import {
  contradicted,
  inCapitals,
  inHex,
  STORED_IDS,
  whereHidden,
  whereWritten,
} from "./support/stored-ids.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Deleting for good takes everything that would be left pointing at what is
 * gone, or is refused: each kind is deleted with everything that can name
 * it around it, on both databases, and then no value of any column of any
 * table holds an id of what went, but the records that keep it
 * (`support/stored-ids.ts`). Who may is `deletion-access.test.ts`.
 */

/** Something in the trash, and everything around it. */
interface Arranged {
  id: string;
  name: string;
  /** The dashboard that goes: itself, or one in it. */
  board: string | null;
  /** Every id that goes with it, its own among them, and what is kept for it as it is stored. */
  gone: string[];
  /** Questions among them, in the thing or left off a dashboard that stays. */
  goneQuestions: string[];
  /** The dashboard that stays, for one that shows a question that goes. */
  stays: string | null;
}

/** Every place that held an id of what a deletion took, over all the kinds deleted. */
const filled = new Set<string>();
/** Every place that held a sealed or hashed value then. */
const hidden = new Set<string>();

describe.each(DATABASES)("what goes with a deletion $name", ({ skipped, open }) => {
  let world: World;
  let db: Database;
  let drop: () => Promise<void> = async () => {};
  let analystId: string;

  beforeAll(async () => {
    if (skipped) return;
    const opened = await open();
    drop = opened.drop;
    world = await buildWorld({
      rows: true,
      ...(opened.database ? { database: opened.database } : {}),
    });
    db = world.server.services.db;
    analystId = world.ids.analyst;
    await sharing(world.admin);
    await turnOnAgents(world.admin);
  }, 120_000);
  afterAll(async () => {
    await world?.server.stop();
    await drop();
  });

  const question = async (name: string, collectionId: string, query: Query = world.orders()) =>
    (await world.analyst.ok(questionRoutes.create, { body: { name, collectionId, query } })).id;
  const dashboard = async (name: string, collectionId: string) =>
    (await world.analyst.ok(dashboardRoutes.create, { body: { name, collectionId } })).id;
  const builtOn = (questionId: string): Query => ({
    type: "structured",
    version: 1,
    datasourceId: world.ids.source,
    source: { type: "question", questionId },
    stages: [{}],
  });

  /** Keeps a result for a question, wherever this server keeps them; returns its rows as they are written. */
  async function keepResult(questionId: string): Promise<string> {
    const now = world.server.clock.now();
    const result = newId();
    const { cache } = world.server.services.pipeline;
    // With one server, results are in its memory instead.
    if (!cache.shared) {
      const collected = { columns: [], rowCount: 0, truncated: false, bytes: 0 };
      await cache.write(
        result,
        { collected, durationMs: 1, computedAt: now.getTime() },
        {
          datasourceId: world.ids.source,
          questionId,
          settingsVersion: 1,
          metadataGeneration: 1,
          expiresAt: now.getTime() + 60 * 60_000,
          spread: 1,
          kind: "cache",
        },
      );
    }
    await db.insert(storedResults).values({
      id: result,
      key: result,
      kind: "cache",
      datasourceId: world.ids.source,
      questionId,
      settingsVersion: 1,
      metadataGeneration: 1,
      resultBytes: 1,
      storedBytes: 1,
      chunks: 1,
      computedAt: now,
      // By the database's clock, which every time a result is kept with is.
      expiresAt: sql`now() + interval '1 hour'`,
      usedAt: now,
    });
    const data = Buffer.from(`rows of ${questionId}`);
    await db.insert(storedResultChunks).values({ resultId: result, seq: 0, data });
    return inHex(data);
  }

  /** How many results are kept for these questions. */
  const keptFor = (questionIds: string[]): Promise<number> =>
    world.server.services.pipeline.cache.keptFor(
      questionIds,
      world.server.clock.now().getTime(),
      db,
    );

  /** What names a question or dashboard from beside it: everything but what would hold it. */
  async function surround(target: { kind: "question" | "dashboard"; id: string }, shown: string[]) {
    const now = world.server.clock.now();
    const link = await makeLink(world.admin, target);
    const run = newId();
    await db.insert(queryExecutions).values({
      id: run,
      startedAt: now,
      userId: analystId,
      questionId: target.kind === "question" ? target.id : null,
      dashboardId: target.kind === "dashboard" ? target.id : null,
      context: "question",
      publicLinkId: link.id,
      publicationId: newId(),
    });
    const subscription = await subscribe(db, {
      ownerId: world.ids.viewer,
      item: target,
      people: [world.ids.viewer],
      now,
      sending: { requestedBy: world.ids.viewer, to: world.ids.viewer },
    });
    const made = [
      await draft(db, { userId: analystId, now, kind: target.kind, replaces: target.id }),
      await draft(db, { userId: analystId, now, shows: shown }),
      await draft(db, { userId: analystId, now, kind: target.kind, publishedAs: target.id }),
    ];
    await db.insert(jobs).values({
      id: newId(),
      kind: "history",
      payload: { entityType: target.kind, entityId: target.id },
      dedupeKey: `history:${target.kind}:${target.id}`,
      runAt: new Date(now.getTime() + 60_000),
      createdAt: now,
    });
    const kept: string[] = [];
    const [first] = shown;
    if (first) {
      kept.push(await keepResult(first));
      // One of a question that stays is neither counted nor dropped.
      await keepResult(world.ids.ordersQuestion);
    }
    return { run, gone: [link.id, subscription, ...made, ...kept] };
  }

  /** A dashboard that stays, showing a question that goes, with one it no longer shows built on it. */
  async function shownElsewhere(questionId: string): Promise<{ stays: string; leftOff: string }> {
    const stays = await dashboard(`Stays ${newId()}`, world.ids.shared);
    await showOn(world.analyst, stays, world.ids.ordersQuestion);
    await showOn(world.analyst, stays, questionId);
    await showOn(world.analyst, stays, questionId);
    const { id: leftOff } = await addOwnedQuestion(world.analyst, stays, {
      name: "Left off",
      query: builtOn(questionId),
    });
    await takeOff(world.analyst, stays, leftOff);
    // A link stopped since still holds the copy it showed.
    const stopped = await makeLink(world.admin, { kind: "dashboard", id: stays });
    await db
      .update(publicLinks)
      .set({ stoppedAt: world.server.clock.now() })
      .where(eq(publicLinks.id, stopped.id));
    return { stays, leftOff };
  }

  const arrangements: Record<Kind, () => Promise<Arranged>> = {
    async question() {
      const name = `Doomed question ${newId()}`;
      const id = await question(name, world.ids.shared);
      const { stays, leftOff } = await shownElsewhere(id);
      const around = await surround({ kind: "question", id }, [id]);
      return {
        id,
        name,
        stays,
        board: null,
        goneQuestions: [id, leftOff],
        gone: [id, leftOff, ...around.gone],
      };
    },
    async dashboard() {
      const name = `Doomed dashboard ${newId()}`;
      const id = await dashboard(name, world.ids.shared);
      const own = await addOwnedQuestion(world.analyst, id, {
        name: "Its own",
        query: world.orders(),
      });
      const off = await addOwnedQuestion(world.analyst, id, {
        name: "Its own, taken off",
        query: world.orders(),
      });
      await takeOff(world.analyst, id, off.id);
      const around = await surround({ kind: "dashboard", id }, [own.id]);
      return {
        id,
        name,
        stays: null,
        board: id,
        goneQuestions: [own.id, off.id],
        gone: [id, own.id, off.id, ...around.gone],
      };
    },
    async collection() {
      const make = async (called: string, parentId: string) =>
        (await world.analyst.ok(collectionRoutes.create, { body: { name: called, parentId } })).id;
      const name = `Doomed collection ${newId()}`;
      const id = await make(name, world.ids.shared);
      const inner = await make("Inside it", id);
      const base = await question("Read by another", id);
      const built = await question("Built on it", inner, builtOn(base));
      await db.execute(sql`
        update questions set reads_basis = ${JSON.stringify({
          generation: 1,
          questions: [{ id: base, revision: 1 }],
          resolved: true,
        })}::jsonb where id = ${built}::uuid`);
      const board = await dashboard("A board in it", inner);
      await showOn(world.analyst, board, built);
      const own = await addOwnedQuestion(world.analyst, board, {
        name: "The board's own",
        query: world.orders(),
      });
      const { stays, leftOff } = await shownElsewhere(base);
      const around = await surround({ kind: "dashboard", id: board }, [base]);
      // What names the collection itself: sharing, a draft made for it, limits of tokens.
      const content = await world.admin.ok(permissionRoutes.content, {});
      await world.admin.ok(permissionRoutes.replaceContent, {
        body: {
          revision: content.revision,
          grants: [
            ...content.grants,
            { groupId: EVERYONE_GROUP_ID, collectionId: inner, level: "view" },
          ],
        },
      });
      await draft(db, { userId: analystId, now: world.server.clock.now(), into: inner });
      const only = await makeToken(world.analyst, ["content:read"], {
        name: "Only there",
        collectionIds: [id, inner],
      });
      await makeToken(world.analyst, ["content:read"], {
        name: "There and elsewhere",
        collectionIds: [inner, world.ids.shared],
      });
      const now = world.server.clock.now();
      const limit = [inner, world.ids.shared];
      await allowedApp(db, { userId: analystId, by: analystId, collectionIds: limit, now });
      return {
        id,
        name,
        stays,
        board,
        goneQuestions: [base, built, own.id, leftOff],
        gone: [id, inner, base, built, board, own.id, leftOff, only.id, ...around.gone],
      };
    },
  };

  it
    .skipIf(skipped)
    .each(
      (["question", "dashboard", "collection"] as const).flatMap((kind) =>
        (["as the database writes them", "in capitals"] as const).map((ids) => ({ kind, ids })),
      ),
    )(
    "of a $kind, its ids kept $ids: every place that named it is empty, but the records that keep it",
    async ({ kind, ids }) => {
      const arranged = await arrangements[kind]();
      // A request may spell an id in either, and what was kept of one that did names the same thing.
      const asked = ids === "in capitals" ? arranged.id.toUpperCase() : arranged.id;
      await trash(world.server, world.analyst, kind, asked);
      await db.execute(sql`
        insert into recent_views (user_id, entity_type, entity_id, viewed_at)
        values (${world.ids.viewer}::uuid, ${kind}, ${arranged.id}::uuid, now())
        on conflict do nothing`);
      if (arranged.board) {
        await db
          .insert(dashboardTabs)
          .values({ id: newId(), dashboardId: arranged.board, name: "A tab", position: 0 });
      }
      const place = { at: "2026-01-01 00:00:00+00", id: arranged.id };
      await writeTrashPlace(db, place, world.server.clock.now());
      for (const place of await whereWritten(db, arranged.gone)) filled.add(place);
      for (const place of await whereHidden(db)) hidden.add(place);
      if (ids === "in capitals") {
        const uuids = arranged.gone.filter((id) => idSchema.safeParse(id).success);
        expect(await inCapitals(db, uuids)).toEqual(
          expect.arrayContaining([
            "audit_events.entity_id",
            "jobs.payload",
            "public_links.copy",
            "revisions.snapshot",
            "settings.value",
            "subscriptions.spec",
          ]),
        );
      }
      const before = arranged.stays
        ? await revisionOf(world.server, "dashboard", arranged.stays)
        : 0;

      const keptBeside = await keptFor([world.ids.ordersQuestion]);
      expect(keptBeside).toBeGreaterThan(0);

      const shown = await deleteForGood(world.analyst, kind, asked);

      const kept = Object.entries(STORED_IDS).flatMap(([place, { content }]) =>
        content === "stays" ? [place] : [],
      );
      // A token's own events name it as every event names what it was about.
      expect((await whereWritten(db, arranged.gone)).filter((at) => !kept.includes(at))).toEqual(
        [],
      );
      expect(shown).toMatchObject({
        leftOff: arranged.stays ? 1 : 0,
        subscriptions: { count: 1, named: [] },
        publicLinks: { count: 1, named: [] },
        // One published already goes unsaid: it is a draft no more.
        drafts: { count: 2, named: [{ name: "Drafted" }, { name: "Drafted" }] },
        dashboards: { count: arranged.stays ? 1 : 0 },
        cards: arranged.stays ? 2 : 0,
        results: 1,
        tokens: kind === "collection" ? 1 : 0,
        heldBy: { questions: { count: 0 }, publicLinks: { count: 0 } },
      });

      if (arranged.stays) {
        // The dashboard that stays keeps its other card, at a new revision its history has.
        const board = await world.analyst.ok(dashboardRoutes.get, {
          params: { id: arranged.stays },
        });
        expect(board.revision).toBe(before + 1);
        expect(board.cards.map((card) => card.kind === "question" && card.questionId)).toEqual([
          world.ids.ordersQuestion,
        ]);
        const [snapshot] = await db
          .select({ snapshot: revisions.snapshot, automatic: revisions.automatic })
          .from(revisions)
          .where(sql`${revisions.entityId} = ${arranged.stays}
            and ${revisions.revision} = ${before + 1}`);
        expect(snapshot?.automatic).toBe(false);
        // Whatever letters the snapshot before it had.
        expect(JSON.stringify(snapshot?.snapshot).toLowerCase()).not.toContain(arranged.id);
        // Its next save starts from what is stored.
        await showOn(world.analyst, arranged.stays, world.ids.ordersQuestion);
      }
      expect(await keptFor(arranged.goneQuestions)).toBe(0);
      expect(await keptFor([world.ids.ordersQuestion])).toBe(keptBeside);
      // Its first event still says what it was called.
      const { events } = await world.admin.ok(activityRoutes.list, {
        query: { kind: `${kind}.create`, limit: 100 },
      });
      expect(events.find((event) => event.entity?.id === arranged.id)?.entity?.name).toBe(
        arranged.name,
      );
    },
    120_000,
  );

  it.skipIf(skipped)("a result on its way when its question goes is not kept", async () => {
    const { services, fake } = world.server;
    const { cache } = services.pipeline;
    const caches = (cacheTtlSeconds: number | null) =>
      db.update(dataSources).set({ cacheTtlSeconds }).where(eq(dataSources.id, world.ids.source));
    const answers = fake.runs;
    if (!answers) throw new Error("The world's tables hold no rows.");
    const run = (id: string) =>
      runResult(world.analyst, runRoutes.question, { params: { id }, body: {} });
    const stays = await question("Answered in time", world.ids.shared);
    const goes = await question("Answered too late", world.ids.shared, world.table("customers"));
    await caches(600);
    try {
      await run(stays);
      expect(await keptFor([stays])).toBe(1);
      const held = cache.memoryBytes;
      let asked = () => {};
      let answer = () => {};
      const reached = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const free = new Promise<void>((resolve) => {
        answer = resolve;
      });
      fake.runs = async (...statement) => {
        asked();
        await free;
        return answers(...statement);
      };
      const running = run(goes);
      await reached;
      await trash(world.server, world.analyst, "question", goes);
      await deleteForGood(world.analyst, "question", goes);
      answer();
      // Who asked for it has their answer; nobody else will.
      expect((await running).fromCache).toBe(false);
      expect(await keptFor([goes])).toBe(0);
      expect(cache.memoryBytes).toBe(held);
    } finally {
      fake.runs = answers;
      await caches(null);
    }
  });

  it.skipIf(skipped)("the runs of what went stay, with nothing of it", async () => {
    const id = await question(`Ran ${newId()}`, world.ids.shared);
    const { run } = await surround({ kind: "question", id }, [id]);
    await trash(world.server, world.analyst, "question", id);
    await deleteForGood(world.analyst, "question", id);
    const [left] = await db.select().from(queryExecutions).where(eq(queryExecutions.id, run));
    expect(left).toMatchObject({
      userId: analystId,
      questionId: null,
      publicLinkId: null,
      publicationId: null,
    });
  });

  it.skipIf(skipped)(
    "a token's limit never widens: narrowed, or revoked with the last",
    async () => {
      const make = async (name: string) =>
        (
          await world.analyst.ok(collectionRoutes.create, {
            body: { name, parentId: world.ids.shared },
          })
        ).id;
      const [first, second] = [await make("First"), await make("Second")];
      const token = await makeToken(world.analyst, ["content:read"], {
        name: "Two places",
        collectionIds: [first, second],
      });
      const limits = async () =>
        (await db.select().from(accessTokens).where(eq(accessTokens.id, token.id))).map(
          (row) => row.collectionIds,
        );
      for (const id of [first, second]) await trash(world.server, world.analyst, "collection", id);
      expect((await previewOf(world.analyst, "collection", first)).tokens).toBe(0);
      await deleteForGood(world.analyst, "collection", first);
      expect(await limits()).toEqual([[second]]);
      // One revoked already is not said to end; it goes all the same.
      const revoked = await makeToken(world.analyst, ["content:read"], { collectionIds: [second] });
      await world.analyst.ok(tokenRoutes.revoke, { params: { id: revoked.id } });
      expect((await deleteForGood(world.analyst, "collection", second)).tokens).toBe(1);
      expect(await limits()).toEqual([]);
      expect(await db.select().from(accessTokens).where(eq(accessTokens.id, revoked.id))).toEqual(
        [],
      );
      const events = await db
        .select({ details: auditEvents.details, entityId: auditEvents.entityId })
        .from(auditEvents)
        .where(eq(auditEvents.action, "token.revoke"));
      expect(events).toContainEqual({
        entityId: token.id,
        details: { owner: analystId, name: "Two places" },
      });
    },
  );

  it.skipIf(skipped)(
    "a token limited to what goes and to an id of nothing ends, and is counted",
    async () => {
      const { id } = await world.admin.ok(collectionRoutes.create, {
        body: { name: "The only one there", parentId: world.ids.shared },
      });
      const token = await makeToken(world.admin, ["content:read"], { collectionIds: [id] });
      await db
        .update(accessTokens)
        .set({ collectionIds: [newId(), id] })
        .where(eq(accessTokens.id, token.id));
      const live = async () =>
        (await verifyAccessToken(world.server.services, token.secret, HERE)) !== null;
      await trash(world.server, world.admin, "collection", id);
      expect(await live()).toBe(true);
      expect((await deleteForGood(world.admin, "collection", id)).tokens).toBe(1);
      expect(await live()).toBe(false);
      expect(await db.select().from(accessTokens).where(eq(accessTokens.id, token.id))).toEqual([]);
    },
  );

  it.skipIf(skipped)("what holds a deletion is named, and nothing is done", async () => {
    const base = await question(`Needed ${newId()}`, world.ids.shared);
    const mine = await question("Built by the analyst", world.ids.shared, builtOn(base));
    const theirs = await world.admin.ok(questionRoutes.create, {
      body: {
        name: "Built out of sight",
        collectionId: (await world.admin.me()).user.personalCollectionId,
        query: builtOn(base),
      },
    });
    const board = await dashboard("Shown to strangers", world.ids.shared);
    await showOn(world.analyst, board, base);
    const link = await makeLink(world.admin, { kind: "dashboard", id: board });
    await trash(world.server, world.analyst, "question", base);

    const shown = await previewOf(world.analyst, "question", base);
    expect(shown.heldBy).toEqual({
      questions: { count: 2, named: [{ id: mine, name: "Built by the analyst" }] },
      publicLinks: { count: 1, named: [] },
    });
    const refused = await confirmDeletion(world.analyst, "question", base, shown);
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", details: { heldBy: { questions: 2, publicLinks: 1 } } } },
    });
    const { message } = (refused.body as { error: { message: string } }).error;
    // Nobody is told to change what they cannot find, but who can.
    expect(message).toBe(
      "This question cannot be deleted: questions “Built by the analyst” and 1 more are built on it, and a public link to something else shows it. An administrator can see what holds it.",
    );
    expect(JSON.stringify(refused.body)).not.toContain("Built out of sight");
    expect(JSON.stringify(shown)).not.toContain("Built out of sight");
    expect(JSON.stringify([shown, refused.body])).not.toContain(link.reference);
    // An administrator is told of both, and of the link.
    const all = await previewOf(world.admin, "question", base);
    expect(all.heldBy.questions.named.map((each) => each.id).sort()).toEqual(
      [mine, theirs.id].sort(),
    );
    expect(all.heldBy.publicLinks.named).toEqual([
      { id: link.id, name: `Website (${link.reference})` },
    ]);
    // Nothing was done: it is still shown, still linked, still in the trash.
    expect(
      await db.select().from(dashboardCards).where(eq(dashboardCards.questionId, base)),
    ).toHaveLength(1);

    // Free of both, it goes.
    for (const id of [mine, theirs.id]) {
      await trash(world.server, world.admin, "question", id);
      await deleteForGood(world.admin, "question", id);
    }
    await db
      .update(publicLinks)
      .set({ stoppedAt: world.server.clock.now() })
      .where(eq(publicLinks.id, link.id));
    await deleteForGood(world.analyst, "question", base);
    expect(await db.select().from(questions).where(eq(questions.id, base))).toEqual([]);
  });

  it.skipIf(skipped)(
    "a question built on it holds it by itself, and so does a public link",
    async () => {
      const built = await question(`Built upon ${newId()}`, world.ids.shared);
      await question("The one built on it", world.ids.shared, builtOn(built));
      const linked = await question(`Shown elsewhere ${newId()}`, world.ids.shared);
      const board = await dashboard("Open to strangers", world.ids.shared);
      await showOn(world.analyst, board, linked);
      await makeLink(world.admin, { kind: "dashboard", id: board });
      for (const { id, heldBy, says } of [
        {
          id: built,
          heldBy: { questions: 1, publicLinks: 0 },
          says: "question “The one built on it” is built on it. First change or delete what is built on it.",
        },
        {
          id: linked,
          heldBy: { questions: 0, publicLinks: 1 },
          says: "a public link to something else shows it. An administrator can see what holds it.",
        },
      ]) {
        await trash(world.server, world.analyst, "question", id);
        const shown = await previewOf(world.analyst, "question", id);
        const refused = await confirmDeletion(world.analyst, "question", id, shown);
        expect(refused).toMatchObject({
          status: 409,
          body: {
            error: {
              code: "conflict",
              details: { heldBy },
              message: expect.stringContaining(says),
            },
          },
        });
        expect(await db.select().from(questions).where(eq(questions.id, id))).toHaveLength(1);
      }
    },
  );

  it.skipIf(skipped)("what was confirmed is what is deleted", async () => {
    const id = await question(`Confirmed ${newId()}`, world.ids.shared);
    await trash(world.server, world.analyst, "question", id);
    const shown = await previewOf(world.analyst, "question", id);
    // Something more would go with it than was shown.
    await subscribe(db, {
      ownerId: world.ids.viewer,
      item: { kind: "question", id },
      people: [world.ids.viewer],
      now: world.server.clock.now(),
    });
    const more = await confirmDeletion(world.analyst, "question", id, shown);
    expect(more).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    // Another person's confirmation is not theirs to send.
    const again = await previewOf(world.analyst, "question", id);
    const borrowed = await confirmDeletion(world.admin, "question", id, again);
    expect(borrowed.status).toBe(409);
    expect(await revisionOf(world.server, "question", id)).toBe(shown.revision);
    // Restored and put there again, it is not what was confirmed.
    const revision = await revisionOf(world.server, "question", id);
    await world.analyst.ok(questionRoutes.restore, { params: { id }, body: { revision } });
    expect((await confirmDeletion(world.analyst, "question", id, again)).status).toBe(409);
    await trash(world.server, world.analyst, "question", id);
    expect((await confirmDeletion(world.analyst, "question", id, again)).status).toBe(409);
    // Shown anew, it goes once; twice is refused as for what does not exist.
    const last = await previewOf(world.analyst, "question", id);
    expect((await confirmDeletion(world.analyst, "question", id, last)).status).toBe(200);
    expect(await confirmDeletion(world.analyst, "question", id, last)).toMatchObject({
      status: 404,
      body: { error: { message: "There is no such question, or you do not have access to it." } },
    });
  });

  it.skipIf(skipped)("what was shown by name is compared by name", async () => {
    const id = await question(`Named ${newId()}`, world.ids.shared);
    await subscribe(db, {
      ownerId: world.ids.viewer,
      item: { kind: "question", id },
      people: [world.ids.viewer],
      now: world.server.clock.now(),
    });
    await trash(world.server, world.analyst, "question", id);
    const shown = await previewOf(world.admin, "question", id);
    const viewer = await world.admin.ok(userRoutes.get, { params: { id: world.ids.viewer } });
    expect(shown.subscriptions.named.map(({ name }) => name)).toEqual([viewer.name]);
    // The same subscription as it was, and another name for whose it is.
    await changePerson(world.admin, viewer.id, { name: "Vera Renamed" });
    const renamed = await confirmDeletion(world.admin, "question", id, shown);
    expect(renamed).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    // To who may not see whose it is, nothing changed.
    const counted = await previewOf(world.analyst, "question", id);
    expect(counted.subscriptions).toEqual({ count: 1, named: [] });
    await changePerson(world.admin, viewer.id, { name: viewer.name });
    expect((await confirmDeletion(world.analyst, "question", id, counted)).status).toBe(200);
  });

  it.skipIf(skipped)(
    "another token in the place of the one that was shown is not ended",
    async () => {
      const { id } = await world.analyst.ok(collectionRoutes.create, {
        body: { name: `One token ${newId()}`, parentId: world.ids.shared },
      });
      const limited = () => makeToken(world.analyst, ["content:read"], { collectionIds: [id] });
      const first = await limited();
      await trash(world.server, world.analyst, "collection", id);
      const shown = await previewOf(world.analyst, "collection", id);
      await world.analyst.ok(tokenRoutes.revoke, { params: { id: first.id } });
      const second = await limited();
      const refused = await confirmDeletion(world.analyst, "collection", id, shown);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      const again = await previewOf(world.analyst, "collection", id);
      // As many as before, and not the same.
      expect(again.tokens).toBe(shown.tokens);
      const [kept] = await db.select().from(accessTokens).where(eq(accessTokens.id, second.id));
      expect(kept?.revokedAt).toBeNull();
      expect((await confirmDeletion(world.analyst, "collection", id, again)).status).toBe(200);
    },
  );

  it.skipIf(skipped)("what was shown as held is not deleted once nothing holds it", async () => {
    const id = await question(`Held ${newId()}`, world.ids.shared);
    const built = await question(`Built ${newId()}`, world.ids.shared, builtOn(id));
    for (const each of [id, built]) await trash(world.server, world.analyst, "question", each);
    const held = await previewOf(world.analyst, "question", id);
    expect(held.heldBy.questions.count).toBe(1);
    await deleteForGood(world.analyst, "question", built);
    const done = await confirmDeletion(world.analyst, "question", id, held);
    expect(done).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    const free = await deleteForGood(world.analyst, "question", id);
    expect(free.heldBy.questions.count).toBe(0);
  });

  it.skipIf(skipped)("a sending under way ends once, its subscription stopped or not", async () => {
    const id = await question(`Sent ${newId()}`, world.ids.shared);
    const input = {
      item: { kind: "question", id } as const,
      now: world.server.clock.now(),
    };
    const subscriptionOf = (ownerId: string) =>
      subscribe(db, {
        ...input,
        ownerId,
        people: [ownerId],
        sending: { requestedBy: ownerId, to: ownerId },
      });
    const stopped = await subscriptionOf(analystId);
    const goesOn = await subscriptionOf(world.ids.viewer);
    await world.analyst.ok(subscriptionRoutes.change, {
      params: { id: stopped },
      body: { revision: 1, action: "stop" },
    });
    await trash(world.server, world.analyst, "question", id);
    expect((await deleteForGood(world.analyst, "question", id)).subscriptions.count).toBe(1);
    expect(await db.select().from(sendings).where(eq(sendings.itemId, id))).toEqual([]);
    expect(
      await db
        .select()
        .from(deliveries)
        .where(inArray(deliveries.subscriptionId, [stopped, goesOn])),
    ).toEqual([]);
    const sent = await db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "subscription.send"), eq(auditEvents.entityId, id)));
    expect(sent.map((event) => event.details.subscriptionId).sort()).toEqual(
      [stopped, goesOn].sort(),
    );
  });

  it.skipIf(skipped)("whose subscription and which draft, only to who may see them", async () => {
    const id = await question("Sent and drafted", world.ids.shared);
    const now = world.server.clock.now();
    const { viewer } = world.ids;
    for (const ownerId of [viewer, analystId]) {
      await subscribe(db, { ownerId, item: { kind: "question", id }, people: [ownerId], now });
    }
    await draft(db, { userId: viewer, now, shows: [id] });
    const own = await draft(db, { userId: analystId, now, shows: [id] });
    await trash(world.server, world.analyst, "question", id);
    const told = async (client: TestClient) => {
      const { subscriptions: sent, drafts: drafted } = await previewOf(client, "question", id);
      return {
        sent: [sent.count, sent.named.map((each) => each.name).sort()],
        drafted: [drafted.count, drafted.named.map((each) => each.id)],
      };
    };
    expect(await told(world.analyst)).toEqual({
      sent: [2, ["Ana Analyst"]],
      drafted: [2, [own]],
    });
    // An administrator may stop anybody's subscription; a draft is its person's alone.
    const people = await db
      .select({ name: users.name })
      .from(users)
      .where(inArray(users.id, [viewer, analystId]));
    expect(await told(world.admin)).toEqual({
      sent: [2, people.map((each) => each.name).sort()],
      drafted: [2, []],
    });
  });

  it.skipIf(skipped)("a draft that only mentions it stays, and is not counted", async () => {
    const id = await question(`Mentioned ${newId()}`, world.ids.shared);
    const made = { userId: analystId, now: world.server.clock.now() };
    const mentions = await draft(db, { ...made, description: `Compare with ${id}` });
    const shows = await draft(db, { ...made, shows: [id] });
    await trash(world.server, world.analyst, "question", id);
    expect((await deleteForGood(world.analyst, "question", id)).drafts.count).toBe(1);
    const left = await db
      .select({ id: drafts.id })
      .from(drafts)
      .where(inArray(drafts.id, [mentions, shows]));
    expect(left).toEqual([{ id: mentions }]);
    // The link of the one that went answers as a draft that expired or was discarded does.
    await world.analyst.fails(draftRoutes.get, { params: { id: shows } }, "not-found");
    await world.analyst.ok(draftRoutes.get, { params: { id: mentions } });
  });

  it.skipIf(skipped)("a change to what goes with it, by the same ids, is refused too", async () => {
    const id = await question(`Watched ${newId()}`, world.ids.shared);
    const board = await dashboard("Shows it", world.ids.shared);
    await showOn(world.analyst, board, id);
    const subscription = await subscribe(db, {
      ownerId: world.ids.viewer,
      item: { kind: "question", id },
      people: [world.ids.viewer],
      now: world.server.clock.now(),
    });
    await trash(world.server, world.analyst, "question", id);
    const refuses = async (change: () => Promise<unknown>) => {
      const shown = await previewOf(world.analyst, "question", id);
      await change();
      const refused = await confirmDeletion(world.analyst, "question", id, shown);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      expect(await db.select().from(questions).where(eq(questions.id, id))).toHaveLength(1);
    };
    // The dashboard that would lose its card was saved.
    await refuses(async () =>
      world.analyst.ok(dashboardRoutes.save, {
        params: { id: board },
        body: {
          ...documentOf(await world.analyst.ok(dashboardRoutes.get, { params: { id: board } })),
          name: "Shows it still",
        },
      }),
    );
    // Its card is another card.
    await refuses(() =>
      db.update(dashboardCards).set({ id: newId() }).where(eq(dashboardCards.questionId, id)),
    );
    // The subscription that would end is another one than was counted.
    await refuses(() =>
      world.viewer.ok(subscriptionRoutes.change, {
        params: { id: subscription },
        body: { revision: 1, action: "pause" },
      }),
    );
    await deleteForGood(world.analyst, "question", id);
  });

  it.skipIf(skipped)("what loses a card in the trash was put there when it was", async () => {
    const id = await question("On a board in the trash", world.ids.shared);
    const board = await dashboard("There since", world.ids.shared);
    await showOn(world.analyst, board, id);
    await trash(world.server, world.analyst, "dashboard", board);
    const since = world.server.clock.now().toISOString();
    const listed = async () => {
      const { items } = await world.analyst.ok(trashRoutes.list, { query: { limit: 100 } });
      return items.find((item) => item.id === board);
    };
    expect(await listed()).toMatchObject({ archivedAt: since });
    world.server.clock.advance(60 * 60 * 1000);
    await trash(world.server, world.analyst, "question", id);
    await deleteForGood(world.analyst, "question", id);
    expect(await listed()).toMatchObject({
      archivedAt: since,
      updatedAt: world.server.clock.now().toISOString(),
    });
  });

  it.skipIf(skipped)("a deletion that fails midway leaves everything", async () => {
    const collection = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Whole", parentId: world.ids.shared },
    });
    const held = await question("In it", collection.id);
    const viewer = await subscribe(db, {
      ownerId: world.ids.viewer,
      item: { kind: "question", id: held },
      people: [world.ids.viewer],
      now: world.server.clock.now(),
    });
    await trash(world.server, world.analyst, "collection", collection.id);
    const shown = await previewOf(world.analyst, "collection", collection.id);
    // The last of its writes is refused by the database.
    await db.execute(sql`
      create function refuse_event() returns trigger language plpgsql as
        $$ begin raise exception 'refused for the test'; end $$`);
    await db.execute(sql`
      create trigger refuse_event before insert on audit_events for each row
        when (new.action = 'collection.delete') execute function refuse_event()`);
    try {
      const failed = await confirmDeletion(world.analyst, "collection", collection.id, shown);
      expect(failed.status).toBe(500);
    } finally {
      await db.execute(sql`drop trigger refuse_event on audit_events`);
      await db.execute(sql`drop function refuse_event()`);
    }
    expect(await db.select().from(questions).where(eq(questions.id, held))).toHaveLength(1);
    expect(await db.select().from(subscriptions).where(eq(subscriptions.id, viewer))).toHaveLength(
      1,
    );
    // The same confirmation still says what would go.
    expect((await confirmDeletion(world.analyst, "collection", collection.id, shown)).status).toBe(
      200,
    );
  });

  it.skipIf(skipped)("Activity has who, when, what kind, and each name as it was", async () => {
    const collection = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Last quarter", parentId: world.ids.shared },
    });
    const inside = await question("Revenue then", collection.id);
    await trash(world.server, world.analyst, "collection", collection.id);
    await deleteForGood(world.analyst, "collection", collection.id);
    const of = async (id: string, kind: AuditAction) => {
      const { events } = await world.admin.ok(activityRoutes.list, { query: { kind, limit: 100 } });
      return events.find((event) => event.entity?.id === id);
    };
    expect(await of(collection.id, "collection.delete")).toMatchObject({
      actor: { id: analystId, name: "Ana Analyst" },
      entity: { name: "Last quarter" },
      details: { name: "Last quarter" },
    });
    const within = await of(inside, "question.delete");
    expect(within).toMatchObject({
      entity: { name: "Revenue then" },
      details: { name: "Revenue then", with: "Last quarter" },
    });
    // Nothing of the question but its name.
    expect(Object.keys(within?.details ?? {}).sort()).toEqual(["name", "with"]);
    // What was done to it before says which it was, too.
    expect((await of(collection.id, "collection.trash"))?.entity?.name).toBe("Last quarter");
  });

  it.skipIf(skipped)(
    "a draft for a collection that went is saved in its person's own",
    async () => {
      const collection = await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Drafted into", parentId: world.ids.shared },
      });
      const id = await draft(db, {
        userId: analystId,
        now: world.server.clock.now(),
        into: collection.id,
      });
      await trash(world.server, world.analyst, "collection", collection.id);
      await deleteForGood(world.analyst, "collection", collection.id);
      const [left] = await db.select().from(drafts).where(eq(drafts.id, id));
      expect(left?.collectionId).toBeNull();
    },
  );
});

describe("each place an id can be", () => {
  it("held one of something deleted above, so what a deletion does with it was seen", () => {
    expect(contradicted("content", filled, hidden)).toEqual([]);
  });
});

describe("a dashboard whose history cannot be continued", () => {
  it("is recorded whole at the revision it loses its card", async () => {
    const world = await buildWorld();
    try {
      const { db } = world.server.services;
      const { ordersQuestion, dashboard } = world.ids;
      await db.delete(revisions).where(eq(revisions.entityId, dashboard));
      await trash(world.server, world.analyst, "question", ordersQuestion);
      await deleteForGood(world.analyst, "question", ordersQuestion);
      const kept = await db.select().from(revisions).where(eq(revisions.entityId, dashboard));
      expect(kept).toHaveLength(1);
      const [row] = await db.select().from(dashboards).where(eq(dashboards.id, dashboard));
      expect(kept[0]?.revision).toBe(row?.revision);
      expect(JSON.stringify(kept[0]?.snapshot)).not.toContain(ordersQuestion);
    } finally {
      await world.server.stop();
    }
  });
});

describe("the root collection", () => {
  it("and a personal collection are never deleted", async () => {
    const world = await buildWorld();
    try {
      for (const id of [ROOT_COLLECTION_ID, world.ids.viewerPersonal]) {
        const refused = await confirmDeletion(world.admin, "collection", id, {
          revision: await revisionOf(world.server, "collection", id),
          seal: "guessed",
        });
        expect(refused.status).toBe(403);
      }
      const left = await world.server.services.db
        .select({ id: questions.id })
        .from(questions)
        .where(inArray(questions.id, [world.ids.ordersQuestion]));
      expect(left).toHaveLength(1);
    } finally {
      await world.server.stop();
    }
  });
});
