import {
  type CardInput,
  collectionRoutes,
  type DeletionPreview,
  dashboardRoutes,
  type Json,
  newId,
  questionRoutes,
  type SubscriptionSpec,
} from "@novi/core";
import { type SQL, sql } from "drizzle-orm";
import { vi } from "vitest";
import { type Database, type DatabaseHandle, rowsOf } from "../../src/db/database.ts";
import { type DashboardDraftDocument, draftUses } from "../../src/db/draft-documents.ts";
import {
  agentClients,
  agentCodes,
  deliveries,
  drafts,
  sendings,
  subscriptions,
} from "../../src/db/schema.ts";
import { hashToken, newToken } from "../../src/platform/tokens.ts";
import { documentOf } from "./dashboards.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./postgres.ts";
import { type CallResult, revisionOf, type TestClient, type TestServer } from "./server.ts";

/** Deleting for good in tests: asked for as a page asks, and what surrounds a thing deleted. */

export type Kind = "collection" | "dashboard" | "question";

const ROUTES = {
  collection: collectionRoutes,
  dashboard: dashboardRoutes,
  question: questionRoutes,
};

/** The two databases Novi runs on; `open` answers undefined for the test server's own PGlite. */
export const DATABASES: {
  name: string;
  skipped: boolean;
  open: () => Promise<{ database: DatabaseHandle | undefined; drop: () => Promise<void> }>;
}[] = [
  {
    name: "on PGlite",
    skipped: false,
    open: async () => ({ database: undefined, drop: async () => {} }),
  },
  {
    name: ON_REAL_SESSIONS,
    skipped: !hasPostgres,
    open: async () => {
      const fresh = await freshDatabase();
      return { database: await fresh.open({ poolSize: 10 }), drop: fresh.drop };
    },
  },
];

/**
 * Runs `during` while another session holds what `taking` locks, so what is
 * begun in it stops there, on a server whose sessions interleave.
 */
export const whileHeld = (db: Database, taking: SQL, during: () => Promise<void>): Promise<void> =>
  db.transaction(async (tx) => {
    await tx.execute(taking);
    await during();
  });

/** Waits until so many sessions of this database wait for a lock. */
export const lockWaiters = (db: Database, count: number): Promise<true> =>
  vi.waitUntil(
    async () => {
      const [row] = rowsOf(
        await db.execute(sql`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`),
      );
      return Number(row?.n) === count;
    },
    { timeout: 5_000, interval: 10 },
  );

/** Puts something in the trash, at the revision it is at now. */
export async function trash(
  server: Pick<TestServer, "services">,
  client: TestClient,
  kind: Kind,
  id: string,
): Promise<void> {
  await client.ok(ROUTES[kind].trash as typeof collectionRoutes.trash, {
    params: { id },
    body: { revision: await revisionOf(server, kind, id) },
  });
}

/** Takes something out of the trash. */
export async function restore(
  server: Pick<TestServer, "services">,
  client: TestClient,
  kind: Kind,
  id: string,
): Promise<void> {
  await client.ok(ROUTES[kind].restore as typeof collectionRoutes.restore, {
    params: { id },
    body: { revision: await revisionOf(server, kind, id) },
  });
}

/** What deleting it would take, as its dialog reads it. */
export const previewOf = (client: TestClient, kind: Kind, id: string): Promise<DeletionPreview> =>
  client.ok(ROUTES[kind].deletePreview as typeof collectionRoutes.deletePreview, {
    params: { id },
  });

/** Asks for a preview, whatever is answered. */
export const askPreview = (client: TestClient, kind: Kind, id: string): Promise<CallResult> =>
  client.call(ROUTES[kind].deletePreview as typeof collectionRoutes.deletePreview, {
    params: { id },
  });

/** Confirms a deletion as previewed, whatever is answered. */
export const confirmDeletion = (
  client: TestClient,
  kind: Kind,
  id: string,
  shown: Pick<DeletionPreview, "revision" | "seal">,
): Promise<CallResult> =>
  client.call(ROUTES[kind].delete as typeof collectionRoutes.delete, {
    params: { id },
    body: { revision: shown.revision, seal: shown.seal },
  });

/** Previews and deletes, as someone who confirms at once; fails when either is refused. */
export async function deleteForGood(
  client: TestClient,
  kind: Kind,
  id: string,
): Promise<DeletionPreview> {
  const shown = await previewOf(client, kind, id);
  const answer = await confirmDeletion(client, kind, id, shown);
  if (answer.status !== 200) {
    throw new Error(`Deleting the ${kind} answered ${JSON.stringify(answer.body)}`);
  }
  return shown;
}

/** Saves a dashboard with one more card showing a question of a collection; the card's id. */
export async function showOn(
  client: TestClient,
  dashboardId: string,
  questionId: string,
): Promise<string> {
  const read = await client.ok(dashboardRoutes.get, { params: { id: dashboardId } });
  const document = documentOf(read);
  const id = newId();
  const card: CardInput = {
    id,
    tabId: read.tabs[0]?.id ?? null,
    kind: "question",
    questionId,
    x: 0,
    y: document.cards.reduce((most, each) => Math.max(most, each.y + each.h), 0),
    w: 6,
    h: 4,
  };
  await client.ok(dashboardRoutes.save, {
    params: { id: dashboardId },
    body: { ...document, cards: [...document.cards, card] },
  });
  return id;
}

/** Saves a dashboard without the cards that show a question; its own question goes to the trash. */
export async function takeOff(
  client: TestClient,
  dashboardId: string,
  questionId: string,
): Promise<void> {
  const document = documentOf(
    await client.ok(dashboardRoutes.get, { params: { id: dashboardId } }),
  );
  await client.ok(dashboardRoutes.save, {
    params: { id: dashboardId },
    body: {
      ...document,
      cards: document.cards.filter(
        (card) => card.kind !== "question" || card.questionId !== questionId,
      ),
      questions: (document.questions ?? []).filter((question) => question.id !== questionId),
    },
  });
}

/** A subscription as its save writes it, to `people`; with `sending`, one under way and its message. */
export async function subscribe(
  db: Database,
  input: {
    ownerId: string;
    item: SubscriptionSpec["item"];
    people: string[];
    now: Date;
    sending?: { requestedBy: string; to: string };
  },
): Promise<string> {
  const id = newId();
  const jobId = input.sending ? newId() : null;
  await db.insert(subscriptions).values({
    id,
    ownerId: input.ownerId,
    spec: {
      version: 1,
      channel: "email",
      item: input.item,
      tabId: null,
      parameters: {},
      people: input.people,
      groups: [],
      csv: false,
      schedule: { frequency: "hourly", minute: 5 },
    },
    zone: "UTC",
    settledAt: input.now,
    nextAt: new Date(input.now.getTime() + 60 * 60_000),
    jobId,
  });
  if (input.sending && jobId) {
    await db.insert(sendings).values({
      jobId,
      subscriptionId: id,
      revision: 1,
      requestedBy: input.sending.requestedBy,
      itemId: input.item.id,
      itemKind: input.item.kind,
      dueAt: input.now,
      startedAt: input.now,
      recipients: 1,
    });
    await db.insert(deliveries).values({
      id: newId(),
      jobId,
      subscriptionId: id,
      userId: input.sending.to,
      tokenHash: newId(),
      startedAt: input.now,
    });
  }
  return id;
}

/** An app `by` registered, and the code it holds once `userId` allowed it within `collectionIds`. */
export async function allowedApp(
  db: Database,
  input: { userId: string; by: string; collectionIds: string[] | null; now: Date },
): Promise<void> {
  const clientId = newId();
  const redirectUri = "https://app.example/callback";
  await db.insert(agentClients).values({
    id: clientId,
    kind: "registered",
    name: "Reports bot",
    redirectUris: [redirectUri],
    secretHash: hashToken(newToken()),
    refreshes: true,
    createdAt: input.now,
    createdBy: input.by,
  });
  await db.insert(agentCodes).values({
    id: newId(),
    codeHash: hashToken(newToken()),
    questionId: newId(),
    clientId,
    userId: input.userId,
    name: "Reports bot",
    redirectUri,
    challenge: hashToken(newToken()),
    resource: "https://novi.example/mcp",
    scopes: ["content:read"],
    collectionIds: input.collectionIds,
    days: 1,
    refreshes: true,
    createdAt: input.now,
    expiresAt: new Date(input.now.getTime() + 60_000),
  });
}

/** A draft as an agent's tool saves it; `shows` are the questions its cards show. */
export async function draft(
  db: Database,
  input: {
    userId: string;
    now: Date;
    kind?: "question" | "dashboard";
    replaces?: string;
    shows?: string[];
    into?: string;
    publishedAs?: string;
    description?: string;
  },
): Promise<string> {
  const id = newId();
  const document: DashboardDraftDocument = {
    version: 1,
    name: "Drafted",
    description: input.description ?? null,
    parameters: [],
    tabs: [],
    cards: (input.shows ?? []).map((questionId, index) => ({
      id: newId(),
      tabId: null,
      kind: "question",
      questionId,
      x: 0,
      y: index * 4,
      w: 6,
      h: 4,
    })),
    questions: [],
  };
  await db.insert(drafts).values({
    id,
    userId: input.userId,
    kind: input.kind ?? "dashboard",
    document: document as unknown as Record<string, Json>,
    uses: draftUses({ kind: "dashboard", document }),
    replacesId: input.replaces ?? null,
    replacesRevision: input.replaces === undefined ? null : 1,
    collectionId: input.into ?? null,
    tool: "draft_dashboard",
    createdAt: input.now,
    expiresAt: new Date(input.now.getTime() + 24 * 60 * 60_000),
    ...(input.publishedAs === undefined
      ? {}
      : { publishedAt: input.now, publishedId: input.publishedAs, publishedRevision: 1 }),
  });
  return id;
}
