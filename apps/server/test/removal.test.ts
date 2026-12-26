import {
  ADMIN_GROUP_ID,
  activityRoutes,
  authRoutes,
  collectionRoutes,
  dashboardRoutes,
  historyRoutes,
  newId,
  type Query,
  questionRoutes,
  type RemovalPreview,
  type RemovedItems,
  ROOT_COLLECTION_ID,
  tokenRoutes,
  userRoutes,
} from "@novi/core";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decideRemoval } from "../src/access/removal.ts";
import type { Database } from "../src/db/database.ts";
import {
  accessTokens,
  agentUsage,
  auditEvents,
  collections,
  dashboards,
  dataSources,
  groups,
  identities,
  MANUAL_ORIGIN,
  memberships,
  providedAttributes,
  publicLinks,
  queryExecutions,
  questions,
  recentViews,
  sessions,
  settings,
  signInProviders,
  signInTransactions,
  subscriptionStops,
  subscriptions,
  tables,
  uploads,
  users,
  userTokens,
} from "../src/db/schema.ts";
import { administratorsWhoCanSignIn } from "../src/identity/administrators.ts";
import { holdPerson, loadUserSubject, systemSubject } from "../src/identity/subject.ts";
import { hashToken, newToken } from "../src/platform/tokens.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import {
  allowedApp,
  DATABASES,
  deleteForGood,
  draft,
  previewOf,
  showOn,
  subscribe,
  trash,
} from "./support/deletions.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { changePerson, revisionOf, TestClient } from "./support/server.ts";
import {
  contradicted,
  inCapitals,
  STORED_IDS,
  whereHidden,
  whereWritten,
} from "./support/stored-ids.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Removing a deactivated person for good: who may, what of theirs is
 * erased, ends, moves, or goes, and that nothing left anywhere names them,
 * by id, name, address, or anything they came with.
 */

const preview = (client: TestClient, id: string): Promise<RemovalPreview> =>
  client.ok(userRoutes.removePreview, { params: { id } });
const confirmRemoval = (
  client: TestClient,
  id: string,
  shown: Pick<RemovalPreview, "revision" | "seal">,
  items: RemovedItems,
) =>
  client.call(userRoutes.remove, {
    params: { id },
    body: { revision: shown.revision, seal: shown.seal, items },
  });
async function remove(client: TestClient, id: string, items: RemovedItems) {
  const shown = await preview(client, id);
  const answer = await confirmRemoval(client, id, shown, items);
  if (answer.status !== 200) throw new Error(`Refused: ${JSON.stringify(answer.body)}`);
  return shown;
}

describe("who may remove whom", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world?.server.stop());

  it("is an administrator, for someone else who is deactivated", async () => {
    const { db } = world.server.services;
    const adminId = (await world.admin.me()).user.id;
    const admin = await loadUserSubject(db, adminId, null);
    const viewer = await loadUserSubject(db, world.ids.viewer, null);
    if (!admin || !viewer) throw new Error("Missing people.");
    const agent = {
      ...admin,
      invocation: {} as NonNullable<typeof admin.invocation>,
    };
    const other = { id: world.ids.seller, name: "Sam Seller", active: false };
    const table = [
      [admin, other, null],
      [admin, { ...other, active: true }, "conflict"],
      [admin, { id: adminId, name: "Ada Admin", active: false }, "forbidden"],
      [viewer, other, "forbidden"],
      [viewer, { ...other, id: viewer.userId }, "forbidden"],
      [agent, other, "forbidden"],
      [systemSubject("empty the trash"), other, "forbidden"],
    ] as const;
    expect(table.map(([who, whom]) => decideRemoval(who, whom)?.code ?? null)).toEqual(
      table.map(([, , expected]) => expected),
    );
  });

  it("is refused by the routes alike, and removes nobody", async () => {
    const seller = world.ids.seller;
    const guess = { revision: 1, seal: "guessed" };
    const to: RemovedItems = { do: "move", collectionId: world.ids.shared };
    for (const client of [world.analyst, world.viewer]) {
      await client.fails(userRoutes.removePreview, { params: { id: seller } }, "forbidden");
      expect((await confirmRemoval(client, seller, guess, to)).status).toBe(403);
    }
    // Still active: deactivated first.
    await world.admin.fails(userRoutes.removePreview, { params: { id: seller } }, "conflict");
    expect((await confirmRemoval(world.admin, seller, guess, to)).status).toBe(409);
    // Oneself, who is the last administrator too.
    const me = (await world.admin.me()).user.id;
    for (const id of [me, me.toUpperCase()]) {
      await world.admin.fails(userRoutes.removePreview, { params: { id } }, "forbidden");
      expect((await confirmRemoval(world.admin, id, guess, to)).status).toBe(403);
    }
    // The last administrator cannot be deactivated, so nobody can come to remove them.
    const readPerson = (id: string) => world.admin.ok(userRoutes.get, { params: { id } });
    const refused = await world.admin.call(userRoutes.update, {
      params: { id: me },
      body: { revision: (await readPerson(me)).revision, active: false },
    });
    expect(refused.status).toBe(409);
    await world.admin.fails(userRoutes.removePreview, { params: { id: newId() } }, "not-found");
    expect(await world.server.services.db.select().from(users)).toHaveLength(4);
  });

  it("is what was confirmed: a change to them or theirs since is refused", async () => {
    const leaver = await world.server.addUser(world.admin, {
      email: "leaver@example.com",
      name: "Lee Leaver",
    });
    const { id, personalCollectionId } = (await leaver.me()).user;
    await changePerson(world.admin, id, { active: false });
    const to: RemovedItems = { do: "move", collectionId: world.ids.shared };
    const shown = await preview(world.admin, id);
    await world.admin.ok(questionRoutes.create, {
      body: { name: "Put among theirs", collectionId: personalCollectionId, query: world.orders() },
    });
    expect((await confirmRemoval(world.admin, id, shown, to)).status).toBe(409);
    // Renamed since: the same question by its id, and not the one that was shown.
    const listed = await preview(world.admin, id);
    expect(listed.items.inside.questions).toBe(1);
    const { db } = world.server.services;
    const [theirs] = await db
      .select({ id: questions.id, revision: questions.revision })
      .from(questions)
      .where(eq(questions.collectionId, personalCollectionId));
    if (!theirs) throw new Error("Nothing among theirs.");
    await world.admin.ok(questionRoutes.update, {
      params: { id: theirs.id },
      body: { name: "Renamed among theirs", revision: theirs.revision },
    });
    for (const items of [{ do: "delete" }, to] as const) {
      expect((await confirmRemoval(world.admin, id, listed, items)).status).toBe(409);
    }
    expect(await db.select().from(questions).where(eq(questions.id, theirs.id))).toHaveLength(1);
    const again = await preview(world.admin, id);
    expect(again.items.inside).toEqual(listed.items.inside);
    // Reactivated: not the person who was shown.
    await changePerson(world.admin, id, { active: true });
    expect((await confirmRemoval(world.admin, id, again, to)).status).toBe(409);
    await changePerson(world.admin, id, { active: false });
    expect((await confirmRemoval(world.admin, id, again, to)).status).toBe(409);
    await remove(world.admin, id, to);
    // Twice is refused as for nobody.
    expect((await confirmRemoval(world.admin, id, again, to)).status).toBe(404);
  });
});

describe("something a person makes, let in before they were deactivated", () => {
  it("is refused once they are, and once they are gone", async () => {
    const world = await buildWorld();
    try {
      const { db } = world.server.services;
      const id = world.ids.viewer;
      const told = () =>
        db
          .transaction((tx) => holdPerson(tx, id))
          .then(
            () => "held",
            (error: { code?: string }) => error.code,
          );
      expect(await told()).toBe("held");
      await changePerson(world.admin, id, { active: false });
      expect(await told()).toBe("unauthenticated");
      await remove(world.admin, id, { do: "delete" });
      expect(await told()).toBe("unauthenticated");
    } finally {
      await world.server.stop();
    }
  });
});

describe("what an administrator was shown of a removal", () => {
  let world: World;
  let made = 0;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world?.server.stop());

  async function leaving() {
    const client = await world.server.addUser(world.admin, {
      email: `shown${++made}@example.com`,
      name: `Lea Shown ${made}`,
    });
    const { id, personalCollectionId: own } = (await client.me()).user;
    await changePerson(world.admin, id, { active: false });
    return { id, own };
  }
  const ask = (name: string, collectionId: string, query: Query = world.orders()) =>
    world.admin.ok(questionRoutes.create, { body: { name, collectionId, query } });
  const choices = (): RemovedItems[] => [
    { do: "delete" },
    { do: "move", collectionId: world.ids.shared },
  ];

  it("is compared by name too: a shared question renamed, whose sending ends", async () => {
    const { id } = await leaving();
    const sent = await ask("Report A", world.ids.shared);
    await subscribe(world.server.services.db, {
      ownerId: id,
      item: { kind: "question", id: sent.id },
      people: [world.ids.viewer],
      now: world.server.clock.now(),
    });
    const shown = await preview(world.admin, id);
    expect(shown.subscriptions.named.map(({ name }) => name)).toEqual(["Report A"]);
    await world.admin.ok(questionRoutes.update, {
      params: { id: sent.id },
      body: { name: "Report B", revision: sent.revision },
    });
    for (const items of choices()) {
      expect((await confirmRemoval(world.admin, id, shown, items)).status).toBe(409);
    }
    const again = await remove(world.admin, id, { do: "delete" });
    expect(again.subscriptions.named.map(({ name }) => name)).toEqual(["Report B"]);
  });

  it("is compared with what holds it: held then, and free now", async () => {
    const { id, own } = await leaving();
    const theirs = await ask("Theirs", own);
    const built = await ask("Built on it", world.ids.shared, {
      type: "structured",
      version: 1,
      datasourceId: world.ids.source,
      source: { type: "question", questionId: theirs.id },
      stages: [{}],
    });
    const shown = await preview(world.admin, id);
    expect(shown.items.heldBy.questions.count).toBe(1);
    await trash(world.server, world.admin, "question", built.id);
    await deleteForGood(world.admin, "question", built.id);
    for (const items of choices()) {
      expect((await confirmRemoval(world.admin, id, shown, items)).status).toBe(409);
    }
    expect((await remove(world.admin, id, { do: "delete" })).items.heldBy.questions.count).toBe(0);
  });
});

/**
 * Removing takes only someone deactivated, and deactivating is what the one
 * rule of the last way in refuses (`identity/administrators.ts`; every door
 * it guards is in `last-administrator.test.ts`): so whoever a removal takes
 * counted for nothing in it already.
 */
describe("the last administrator who can sign in", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world?.server.stop());

  /** Who the rule counts: active, in Administrators, with a way in. */
  const canSignIn = () =>
    administratorsWhoCanSignIn(world.server.services, world.server.services.db, null);
  const idOf = async (client: TestClient) => (await client.me()).user.id;
  const deactivate = async (id: string) => {
    const { revision } = await world.admin.ok(userRoutes.get, { params: { id } });
    return world.admin.call(userRoutes.update, {
      params: { id },
      body: { revision, active: false },
    });
  };

  it("is never removed, by whichever administrator is still signed in", async () => {
    const { db } = world.server.services;
    const ada = await idOf(world.admin);
    const cai = await idOf(
      await world.server.addUser(world.admin, {
        email: "cai@example.com",
        name: "Cai",
        groupIds: [ADMIN_GROUP_ID],
      }),
    );
    // Ada is signed in, and has no way to sign in again: Cai is the last who has one.
    const [before] = await db.select().from(users).where(eq(users.id, ada));
    await db.update(users).set({ passwordHash: null }).where(eq(users.id, ada));
    expect(await canSignIn()).toEqual([cai]);
    expect(await deactivate(cai)).toMatchObject({
      status: 409,
      body: { error: { message: expect.stringMatching(/no administrator who can sign in/) } },
    });
    await world.admin.fails(userRoutes.removePreview, { params: { id: cai } }, "conflict");
    const to: RemovedItems = { do: "delete" };
    expect(
      (await confirmRemoval(world.admin, cai, { revision: 1, seal: "guessed" }, to)).status,
    ).toBe(409);
    expect(await canSignIn()).toEqual([cai]);

    // With a way in of her own, Ada is counted, and Cai may go.
    await db
      .update(users)
      .set({ passwordHash: before?.passwordHash ?? null })
      .where(eq(users.id, ada));
    expect((await deactivate(cai)).status).toBe(200);
    await remove(world.admin, cai, to);
    expect(await canSignIn()).toEqual([ada]);
  });

  it("is not lost with one who never came: they counted for nothing", async () => {
    const ada = await idOf(world.admin);
    const { user } = await world.admin.ok(userRoutes.create, {
      body: { email: "ivy@example.com", name: "Ivy Invited", groupIds: [ADMIN_GROUP_ID] },
    });
    expect(await canSignIn()).toEqual([ada]);
    expect((await deactivate(user.id)).status).toBe(200);
    await remove(world.admin, user.id, { do: "delete" });
    expect(await canSignIn()).toEqual([ada]);
  });
});

/** Every place that held a removed person's id, over the removals below. */
const filled = new Set<string>();
/** Every place that held a sealed or hashed value then. */
const hidden = new Set<string>();

describe.each(DATABASES)("a removed person $name", ({ skipped, open }) => {
  let world: World;
  let db: Database;
  let drop: () => Promise<void> = async () => {};
  let analystId: string;

  beforeAll(async () => {
    if (skipped) return;
    const opened = await open();
    drop = opened.drop;
    world = await buildWorld(opened.database ? { database: opened.database } : {});
    db = world.server.services.db;
    analystId = world.ids.analyst;
    await sharing(world.admin);
    await turnOnAgents(world.admin);
  }, 120_000);
  afterAll(async () => {
    await world?.server.stop();
    await drop();
  });

  let person = 0;
  /** Someone with one of everything a person can have, deactivated. */
  async function leaver() {
    person++;
    // Each after the one before, so the newest events in Activity are this one's.
    world.server.clock.advance(60_000);
    const now = world.server.clock.now();
    const email = `rita${person}@leaver.example`;
    const name = `Rita Removed${person}`;
    const ip = `198.51.100.${person}`;
    // An administrator, so public links can be published as them.
    await world.server.addUser(world.admin, { email, name, groupIds: [ADMIN_GROUP_ID] });
    const client = new TestClient(world.server, { ip });
    await client.ok(authRoutes.signIn, { body: { email, password: "a good password" } });
    const { id, personalCollectionId: own } = (await client.me()).user;
    const make = async (body: { name: string; collectionId: string; query: Query }) =>
      (await client.ok(questionRoutes.create, { body })).id;

    // In shared collections, and in their own: a folder, a dashboard, questions, one in the trash.
    const shared = await make({
      name: "Left for everyone",
      collectionId: world.ids.shared,
      query: world.orders(),
    });
    const folder = (
      await client.ok(collectionRoutes.create, { body: { name: "Folder", parentId: own } })
    ).id;
    const kept = await make({ name: "In the folder", collectionId: folder, query: world.orders() });
    const top = await make({ name: "At the top", collectionId: own, query: world.orders() });
    const binned = await make({ name: "Thrown away", collectionId: own, query: world.orders() });
    await trash(world.server, client, "question", binned);
    const board = (
      await client.ok(dashboardRoutes.create, { body: { name: "Board", collectionId: own } })
    ).id;
    await showOn(client, board, top);

    // What runs as them, and what others send them.
    const link = await makeLink(client, { kind: "question", id: world.ids.ordersQuestion });
    const theirs = await subscribe(db, {
      ownerId: id,
      item: { kind: "question", id: shared },
      people: [id, world.ids.viewer],
      now,
      sending: { requestedBy: id, to: world.ids.viewer },
    });
    const sentToThem = await subscribe(db, {
      ownerId: analystId,
      item: { kind: "question", id: world.ids.ordersQuestion },
      people: [analystId, id],
      now,
      sending: { requestedBy: id, to: id },
    });

    // Tokens, drafts, identities, uploads, usage, runs, attributes.
    const token = await makeToken(client, ["content:read"], { name: `${name}'s laptop` });
    await client.ok(tokenRoutes.revoke, { params: { id: token.id } });
    await makeToken(client, ["content:read"], { name: `${name}'s other` });
    // It would open nothing once their items are gone, and goes with them, not with those.
    await makeToken(client, ["content:read"], { name: `${name}'s own`, collectionIds: [own] });
    await draft(db, { userId: id, now });
    const provider = newId();
    await db.insert(signInProviders).values({
      id: provider,
      type: "oidc",
      name: `Provider ${person}`,
      slug: `provider-${person}`,
      settings: {},
      admission: {
        version: 1,
        rules: {
          newPeople: "none",
          domains: [],
          requiredClaim: null,
          existingAccounts: false,
          vouches: false,
        },
      },
      groupMappings: { version: 1, mappings: [] },
      attributeMappings: { version: 1, mappings: [] },
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(identities).values({
      id: newId(),
      userId: id,
      providerId: provider,
      subject: `subject-of-${email}`,
      createdAt: now,
    });
    await db.insert(agentUsage).values({ key: `person:${id}`, windowStart: now, calls: 3 });
    await db.update(tables).set({ uploadedBy: id }).where(eq(tables.id, world.ids.customers));
    for (const stage of ["sending", "published"] as const) {
      await db.insert(uploads).values({
        id: newId(),
        userId: id,
        source: world.ids.source,
        fileName: "numbers.csv",
        size: 1,
        stage,
        mode: "create",
        tableId: world.ids.customers,
        revision: 0,
        physical: newId(),
        name: "numbers",
        plan: { version: 1, choices: {} },
        expiresAt: new Date(now.getTime() + 60 * 60_000),
      });
    }
    await db.insert(queryExecutions).values({
      id: newId(),
      startedAt: now,
      userId: id,
      questionId: shared,
      context: "question",
    });
    await changePerson(world.admin, id, { attributes: { desk: `desk-of-${id}` } });
    // What they did for everyone: a data source, a setting, a group, what they threw away.
    await db.update(dataSources).set({ createdBy: id }).where(eq(dataSources.id, world.ids.source));
    await db.update(settings).set({ updatedBy: id });
    const group = newId();
    await db
      .insert(groups)
      .values({ id: group, name: `Group ${person}`, createdAt: now, updatedAt: now });
    await db.insert(memberships).values({
      groupId: group,
      userId: world.ids.viewer,
      origin: MANUAL_ORIGIN,
      grantedBy: id,
      createdAt: now,
    });
    const { shared: into } = world.ids;
    const emptied = (
      await client.ok(collectionRoutes.create, { body: { name: "Emptied", parentId: into } })
    ).id;
    await trash(world.server, client, "collection", emptied);
    const retired = (
      await client.ok(dashboardRoutes.create, { body: { name: "Retired", collectionId: into } })
    ).id;
    await trash(world.server, client, "dashboard", retired);
    await db
      .insert(recentViews)
      .values({ userId: id, entityType: "question", entityId: shared, viewedAt: now })
      .onConflictDoNothing();
    await db.insert(subscriptionStops).values({ subscriptionId: sentToThem, userId: id });
    await db.insert(providedAttributes).values({ userId: id, name: "team", providerId: provider });
    // What the server wrote of attempts at their account.
    await db.insert(auditEvents).values({
      id: newId(),
      at: now,
      actorType: "system",
      action: "user.sign-in-limited",
      entityType: "user",
      entityId: id,
      details: { address: ip, minutes: 15 },
      ipAddress: ip,
    });
    await changePerson(world.admin, id, { active: false });
    // Deactivating ends the ways in. Were one left, or begun at the same moment, it would go too.
    const later = new Date(now.getTime() + 60 * 60_000);
    await db.insert(sessions).values({
      id: newId(),
      tokenHash: hashToken(newToken()),
      userId: id,
      method: "password",
      createdAt: now,
      lastSeenAt: now,
      expiresAt: later,
      ipAddress: ip,
    });
    await allowedApp(db, { userId: id, by: id, collectionIds: null, now });
    await db.insert(userTokens).values({
      id: newId(),
      kind: "password-reset",
      tokenHash: hashToken(newToken()),
      userId: id,
      createdBy: id,
      createdAt: now,
      expiresAt: later,
    });
    await db.insert(signInTransactions).values({
      id: newId(),
      providerId: provider,
      purpose: "trial",
      userId: id,
      providerRevision: 1,
      stateHash: hashToken(newToken()),
      nonce: newToken(),
      verifier: newToken(),
      returnTo: "/",
      bindingHash: hashToken(newToken()),
      createdAt: now,
      expiresAt: later,
    });
    const [secret] = await db
      .select({ hash: users.passwordHash })
      .from(users)
      .where(eq(users.id, id));
    if (!secret?.hash) throw new Error("They have no password.");
    return {
      id,
      name,
      email,
      ip,
      own,
      folder,
      kept,
      top,
      binned,
      board,
      shared,
      link,
      theirs,
      sentToThem,
      says: [id, name, email, ip, `subject-of-${email}`, `desk-of-${id}`, secret.hash],
    };
  }

  /** What is the same however their own items were dealt with. */
  async function expectForgotten(gone: Awaited<ReturnType<typeof leaver>>) {
    // Not one value of any column of any table says who it was.
    expect(await whereWritten(db, gone.says)).toEqual([]);
    expect(await db.select().from(users).where(eq(users.id, gone.id))).toEqual([]);
    expect(await db.select().from(collections).where(eq(collections.id, gone.own))).toEqual([]);
    // What ran as them has ended; what others send went on without them.
    expect(await db.select().from(publicLinks).where(eq(publicLinks.id, gone.link.id))).toEqual([]);
    expect(await db.select().from(subscriptions).where(eq(subscriptions.id, gone.theirs))).toEqual(
      [],
    );
    const [sent] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.id, gone.sentToThem));
    expect(sent?.spec.people).toEqual([analystId]);
    // What they made in a shared collection stays, made by nobody, and its history opens.
    const shared = await world.analyst.ok(questionRoutes.get, { params: { id: gone.shared } });
    expect(shared).toMatchObject({ name: "Left for everyone", createdBy: null, updatedBy: null });
    const { entries } = await world.analyst.ok(historyRoutes.list, {
      params: { kind: "question", id: gone.shared },
      query: {},
    });
    expect(entries.map((entry) => entry.by)).toEqual([null]);
    // An uploaded table is still one, for administrators to manage.
    const [table] = await db.select().from(tables).where(eq(tables.id, world.ids.customers));
    expect(table?.uploadedBy).not.toBeNull();
    // Their events are one person's still, and say of nobody whose.
    const { events } = await world.admin.ok(activityRoutes.list, { query: { limit: 100 } });
    const removal = events.find((event) => event.action === "user.remove");
    const marker = removal?.entity?.id;
    expect(removal).toMatchObject({
      actor: { name: "Ada Admin" },
      entity: { name: null },
    });
    const of = events.filter((event) => event.actor?.id === marker);
    expect(of.map((event) => event.action)).toEqual(
      expect.arrayContaining(["question.create", "public-link.create", "token.create"]),
    );
    expect(of.every((event) => event.actor?.name === null)).toBe(true);
    expect(events.find((event) => event.action === "user.deactivate")?.entity).toEqual({
      id: marker,
      name: null,
    });
    return removal;
  }

  it.skipIf(skipped)(
    "is told of in full, and their items move where the administrator says",
    { timeout: 120_000 },
    async () => {
      const gone = await leaver();
      for (const place of await whereWritten(db, gone.says)) filled.add(place);
      for (const place of await whereHidden(db)) hidden.add(place);
      const home = (
        await world.admin.ok(collectionRoutes.create, {
          body: { name: "Handed over", parentId: ROOT_COLLECTION_ID },
        })
      ).id;
      const shown = await preview(world.admin, gone.id);
      expect(shown).toMatchObject({
        items: { inside: { collections: 1, dashboards: 1, questions: 3 }, cards: 0, tokens: 0 },
        tokens: 0,
        subscriptions: { count: 1, named: [{ id: gone.theirs, name: "Left for everyone" }] },
        publicLinks: {
          count: 1,
          named: [{ id: gone.link.id, name: `Website (${gone.link.reference})` }],
        },
      });
      // Not into what is theirs, nor into the trash, nor nowhere.
      for (const [collectionId, status] of [
        [gone.folder, 400],
        [gone.own, 400],
        [newId(), 404],
      ] as const) {
        const refused = await confirmRemoval(world.admin, gone.id, shown, {
          do: "move",
          collectionId,
        });
        expect({ collectionId, status: refused.status }).toEqual({ collectionId, status });
      }
      const placedAt = await revisionOf(world.server, "question", gone.top);
      expect(
        (await confirmRemoval(world.admin, gone.id, shown, { do: "move", collectionId: home }))
          .status,
      ).toBe(200);

      const removal = await expectForgotten(gone);
      expect(removal?.details).toEqual({
        items: "moved",
        to: home,
        collections: 1,
        dashboards: 1,
        questions: 3,
        subscriptions: 1,
        publicLinks: 1,
      });
      const folder = await world.analyst.ok(collectionRoutes.get, { params: { id: gone.folder } });
      expect(folder).toMatchObject({ parentId: home, personalOwnerId: null });
      const kept = await world.analyst.ok(questionRoutes.get, { params: { id: gone.kept } });
      expect(kept.collectionId).toBe(gone.folder);
      const board = await world.analyst.ok(dashboardRoutes.get, { params: { id: gone.board } });
      expect(board).toMatchObject({ collectionId: home, createdBy: null });
      expect(board.cards).toHaveLength(1);
      const top = await world.analyst.ok(questionRoutes.get, { params: { id: gone.top } });
      expect(top).toMatchObject({ collectionId: home, revision: placedAt + 1 });
      // What was in the trash is there still, where its new place's people find it.
      expect((await previewOf(world.analyst, "question", gone.binned)).revision).toBeGreaterThan(0);
    },
  );

  it.skipIf(skipped)(
    "or their items are deleted with them, unless something that stays needs one",
    { timeout: 120_000 },
    async () => {
      const gone = await leaver();
      for (const place of await whereWritten(db, gone.says)) filled.add(place);
      for (const place of await whereHidden(db)) hidden.add(place);
      const built = await world.admin.ok(questionRoutes.create, {
        body: {
          name: "Built on theirs",
          collectionId: world.ids.shared,
          query: {
            type: "structured",
            version: 1,
            datasourceId: world.ids.source,
            source: { type: "question", questionId: gone.top },
            stages: [{}],
          },
        },
      });
      const shown = await preview(world.admin, gone.id);
      expect(shown.items.heldBy.questions).toEqual({
        count: 1,
        named: [{ id: built.id, name: "Built on theirs" }],
      });
      const refused = await confirmRemoval(world.admin, gone.id, shown, { do: "delete" });
      expect(refused).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      expect((refused.body as { error: { message: string } }).error.message).toContain(
        "“Built on theirs” is built on something in it",
      );
      // Refused whole: they, and what runs as them, are as they were.
      expect((await preview(world.admin, gone.id)).seal).toBe(shown.seal);
      await trash(world.server, world.admin, "question", built.id);
      await db.delete(questions).where(eq(questions.id, built.id));
      await remove(world.admin, gone.id, { do: "delete" });
      const removal = await expectForgotten(gone);
      expect(removal?.details).toMatchObject({ items: "deleted", questions: 3 });
      expect(await db.select().from(dashboards).where(eq(dashboards.id, gone.board))).toEqual([]);
      const items = [gone.folder, gone.kept, gone.top, gone.binned, gone.board];
      const kept = Object.entries(STORED_IDS).flatMap(([place, { content }]) =>
        content === "stays" ? [place] : [],
      );
      expect((await whereWritten(db, items)).filter((place) => !kept.includes(place))).toEqual([]);
    },
  );

  it.skipIf(skipped)(
    "is found in whatever letters their id was kept, and asked for",
    { timeout: 120_000 },
    async () => {
      const gone = await leaver();
      const now = world.server.clock.now();
      // A token of theirs that someone else ended, which the event calls by its name.
      await db.insert(auditEvents).values({
        id: newId(),
        at: now,
        actorType: "user",
        actorId: (await world.admin.me()).user.id,
        action: "token.revoke",
        entityType: "access-token",
        entityId: newId(),
        details: { owner: gone.id, name: `${gone.name}'s tablet` },
      });
      expect(await inCapitals(db, [gone.id, gone.shared])).toEqual(
        expect.arrayContaining([
          "audit_events.details",
          "audit_events.entity_id",
          "subscriptions.spec",
        ]),
      );
      const asked = gone.id.toUpperCase();
      const shown = await preview(world.admin, asked);
      expect(shown.subscriptions).toEqual({
        count: 1,
        named: [{ id: gone.theirs, name: "Left for everyone" }],
      });
      expect((await confirmRemoval(world.admin, asked, shown, { do: "delete" })).status).toBe(200);
      await expectForgotten(gone);
    },
  );

  it.skipIf(skipped)("cannot sign in again, by any way they had", async () => {
    const gone = await leaver();
    const client = new TestClient(world.server, { ip: "203.0.113.77" });
    await remove(world.admin, gone.id, { do: "delete" });
    await client.fails(
      authRoutes.signIn,
      { body: { email: gone.email, password: "a good password" } },
      "unauthenticated",
    );
    // The address is free: whoever is invited with it is someone new.
    const next = await world.admin.ok(userRoutes.create, {
      body: { email: gone.email, name: "Rita Returned" },
    });
    expect(next.user.id).not.toBe(gone.id);
    const { events } = await world.admin.ok(activityRoutes.list, {
      query: { person: next.user.id },
    });
    expect(events.map((event) => event.action)).toEqual(["user.invite"]);
  });
});

/**
 * A person's own collection goes with them whatever becomes of its
 * contents, and with it other people's tokens that are limited to it alone.
 */
describe("someone else's token limited to a removed person's own collection", () => {
  let world: World;
  let db: Database;
  beforeAll(async () => {
    world = await buildWorld();
    db = world.server.services.db;
    await turnOnAgents(world.admin);
  });
  afterAll(() => world?.server.stop());

  let made = 0;
  async function leaving() {
    const client = await world.server.addUser(world.admin, {
      email: `leaving${++made}@example.com`,
      name: `Lea Leaving ${made}`,
    });
    const { id, personalCollectionId: own } = (await client.me()).user;
    // Their own is erased with them, and in no account.
    await makeToken(client, ["content:read"], { collectionIds: [own] });
    await changePerson(world.admin, id, { active: false });
    // Also were it alive still, which deactivating them has ended.
    await db
      .update(accessTokens)
      .set({ revokedAt: null, revokedBy: null })
      .where(eq(accessTokens.userId, id));
    return { id, own };
  }
  const limitedTo = async (collectionIds: string[]) =>
    (await makeToken(world.admin, ["content:read"], { collectionIds })).id;
  const limits = async (ids: string[]) => {
    const rows = await db.select().from(accessTokens).where(inArray(accessTokens.id, ids));
    return ids.map((id) => rows.find((row) => row.id === id)?.collectionIds ?? null);
  };

  it("is said to end, and ends, where there is nothing to move", async () => {
    const { id, own } = await leaving();
    const token = await limitedTo([own]);
    const shown = await remove(world.admin, id, { do: "delete" });
    expect({ alone: shown.tokens, withItems: shown.items.tokens }).toEqual({
      alone: 1,
      withItems: 0,
    });
    expect(await limits([token])).toEqual([null]);
  });

  it.each(["move", "delete"] as const)(
    "is told apart from one that ends with what is in it (%s)",
    async (choice) => {
      const { id, own } = await leaving();
      const { shared } = world.ids;
      const { id: folder } = await world.admin.ok(collectionRoutes.create, {
        body: { name: "Folder", parentId: own },
      });
      const tokens = [
        await limitedTo([own]),
        await limitedTo([folder]),
        await limitedTo([own, folder]),
        await limitedTo([own, shared]),
      ];
      const shown = await remove(
        world.admin,
        id,
        choice === "move" ? { do: "move", collectionId: shared } : { do: "delete" },
      );
      expect({ alone: shown.tokens, withItems: shown.items.tokens }).toEqual({
        alone: 1,
        withItems: 2,
      });
      expect(await limits(tokens)).toEqual(
        choice === "move" ? [null, [folder], [folder], [shared]] : [null, null, null, [shared]],
      );
    },
  );

  it.each([
    { do: "move" as const, with: "a folder" },
    { do: "delete" as const, with: "a folder" },
    { do: "delete" as const, with: "nothing" },
  ])("ends too when all else it names is an id of nothing ($do, $with in it)", async (each) => {
    const { id, own } = await leaving();
    if (each.with !== "nothing") {
      await world.admin.ok(collectionRoutes.create, { body: { name: "Folder", parentId: own } });
    }
    const token = await limitedTo([own]);
    await db
      .update(accessTokens)
      .set({ collectionIds: [own, newId()] })
      .where(eq(accessTokens.id, token));
    const shown = await remove(
      world.admin,
      id,
      each.do === "move" ? { do: "move", collectionId: world.ids.shared } : { do: "delete" },
    );
    expect({ alone: shown.tokens, withItems: shown.items.tokens }).toEqual({
      alone: 1,
      withItems: 0,
    });
    expect(await limits([token])).toEqual([null]);
    expect(await db.select().from(accessTokens).where(eq(accessTokens.id, token))).toEqual([]);
  });

  it.each([
    { do: "move" as const, with: "a folder" },
    { do: "delete" as const, with: "a folder" },
    { do: "delete" as const, with: "nothing" },
  ])("is compared, made or revoked since, for every choice ($do, $with in it)", async (each) => {
    const { id, own } = await leaving();
    if (each.with !== "nothing") {
      await world.admin.ok(collectionRoutes.create, { body: { name: "Folder", parentId: own } });
    }
    const items: RemovedItems =
      each.do === "move" ? { do: "move", collectionId: world.ids.shared } : { do: "delete" };
    const before = await preview(world.admin, id);
    const token = await limitedTo([own]);
    expect((await confirmRemoval(world.admin, id, before, items)).status).toBe(409);
    expect(await limits([token])).toEqual([[own]]);
    const between = await preview(world.admin, id);
    await world.admin.ok(tokenRoutes.revoke, { params: { id: token } });
    expect((await confirmRemoval(world.admin, id, between, items)).status).toBe(409);
    const shown = await remove(world.admin, id, items);
    expect(shown.tokens).toBe(0);
  });
});

describe("each place something of a person can be", () => {
  it("held something of someone removed above, so what a removal does with it was seen", () => {
    expect(contradicted("person", filled, hidden)).toEqual([]);
  });
});

describe("someone who had nothing of their own", () => {
  it("is removed with one event, their personal collection's end being part of it", async () => {
    const world = await buildWorld();
    try {
      const { db } = world.server.services;
      const id = world.ids.viewer;
      await changePerson(world.admin, id, { active: false });
      const shown = await preview(world.admin, id);
      expect(shown.items.inside).toEqual({ collections: 0, dashboards: 0, questions: 0 });
      await remove(world.admin, id, { do: "delete" });
      const [events] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(auditEvents)
        .where(eq(auditEvents.action, "collection.delete"));
      // Their personal collection's own end is the removal's event.
      expect(events?.n).toBe(0);
    } finally {
      await world.server.stop();
    }
  });
});
