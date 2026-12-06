import {
  type Collection,
  type CollectionSort,
  type CollectionSortDirection,
  type CollectionNode as CollectionTreeNode,
  type Item,
  NoviError,
  nameSortKey,
  newId,
} from "@novi/core";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { actionsOf, isTrashed, requireAction } from "../access/actions.ts";
import { type AccessChecker, accessFor, contentAllows } from "../access/checker.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { cursorSeal, judgedPart, type KeyPart, type Part } from "../db/pages.ts";
import { byBytes, collections, dashboards, questions } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { DEFAULT_PART, judgeRows, listedSource, recordView } from "./items.ts";
import { collectionFacts } from "./placement.ts";

/**
 * Collections: one shared tree under the root, and a personal tree per
 * person. Moving and trashing a collection needs `edit` on it and on the
 * collection it is in; the root and personal collections stay where they
 * are. A checker caches the paths it walked, so answers after a change use
 * a fresh one.
 *
 * Every change is decided inside its own transaction, as that transaction
 * sees the tree: under one lock on the tree (exclusive for a change to
 * where a collection is or whether it is in the trash, shared for one that
 * depends on it), on the collection's row locked against the revision the
 * client read. Two moves made at once cannot each pass the other's check
 * and leave a cycle, and nothing is decided on a place that has since
 * changed.
 */

const NOT_FOUND = "There is no such collection.";
const STALE =
  "Someone changed this collection since you opened it. Look at their changes, then make yours again.";

/**
 * How deep collections may nest below the top of their tree (the root, or
 * a personal collection). The top is at depth 0.
 */
export const MAX_COLLECTION_DEPTH = 30;

/**
 * The advisory lock that serializes changes to the collection tree, across
 * servers; an arbitrary constant. Any other user of advisory locks must
 * avoid it.
 */
const COLLECTION_TREE_LOCK = 7_366_840_131;

/**
 * Takes the collection tree's lock for the rest of a transaction:
 * `exclusive` for a change to where a collection is or whether it is in
 * the trash, `shared` for a change that depends on those (anything put in,
 * changed in, or moved between collections). PGlite serves one process and
 * runs one transaction at a time, so the same code is safe there.
 */
export async function lockCollectionTree(
  tx: Executor,
  mode: "shared" | "exclusive",
): Promise<void> {
  await tx.execute(
    mode === "exclusive"
      ? sql`select pg_advisory_xact_lock(${COLLECTION_TREE_LOCK})`
      : sql`select pg_advisory_xact_lock_shared(${COLLECTION_TREE_LOCK})`,
  );
}

/** Refuses a nesting deeper than `MAX_COLLECTION_DEPTH`. */
function tooDeep(): NoviError {
  return new NoviError(
    "invalid-request",
    `Collections can be nested at most ${MAX_COLLECTION_DEPTH} levels deep. Put this one higher up.`,
  );
}

/** How many levels of collections are below one (0 when it holds none), as `tx` sees them. */
async function heightBelow(tx: Executor, id: string): Promise<number> {
  const result = await tx.execute(sql`
    with recursive below as (
      select id, 0 as depth from collections where id = ${id}::uuid
      union
      select c.id, b.depth + 1 from collections c join below b on c.parent_id = b.id
        where b.depth <= ${MAX_COLLECTION_DEPTH}
    )
    select max(depth) as height from below`);
  return Number(rowsOf(result)[0]?.height ?? 0);
}

/**
 * Records whose personal tree a collection and everything below it are in,
 * after a move into or out of one. Run under the tree's exclusive lock.
 */
async function setPersonalOwner(tx: Executor, id: string, owner: string | null): Promise<void> {
  await tx.execute(sql`
    with recursive below as (
      select id from collections where id = ${id}::uuid
      union
      select c.id from collections c join below b on c.parent_id = b.id
    )
    update collections set personal_owner_id = ${owner}::uuid
    where id in (select id from below)`);
}

/** A collection as the API returns it. */
export async function describeCollection(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  id: string,
): Promise<Collection> {
  const path = await checker.collectionPath(id);
  const node = path[0];
  if (!node) throw new NoviError("not-found", NOT_FOUND);
  const [row] = await services.db
    .select({ description: collections.description, revision: collections.revision })
    .from(collections)
    .where(eq(collections.id, id));
  const facts = await collectionFacts(checker, id);
  return {
    id,
    name: node.name,
    description: row?.description ?? null,
    parentId: node.parentId,
    personalOwnerId: path.at(-1)?.ownerId ?? null,
    // A collection above that the person may not see is in the path without its name.
    path: await Promise.all(
      path
        .slice(1)
        .reverse()
        .map(async (step) => ({
          id: step.id,
          name: contentAllows(await checker.collectionLevel(step.id), "view") ? step.name : null,
        })),
    ),
    archived: isTrashed(facts.trash),
    revision: row?.revision ?? 1,
    actions: actionsOf(facts),
  };
}

/** Refuses unless the collection exists and the subject has `need` on it. */
async function require(checker: AccessChecker, id: string, need: "view" | "edit") {
  const path = await checker.collectionPath(id);
  if (path.length === 0) throw new NoviError("not-found", NOT_FOUND);
  await checker.requireCollection(id, need);
  return path;
}

export async function getCollection(
  services: Services,
  checker: AccessChecker,
  subject: UserSubject,
  id: string,
): Promise<Collection> {
  await require(checker, id, "view");
  await recordView(services, services.db, subject.userId, "collection", id);
  return describeCollection(services, checker, id);
}

/** Every collection the subject may see that is not in the trash, their own personal tree included. */
export async function collectionTree(
  services: Services,
  checker: AccessChecker,
  subject: UserSubject,
): Promise<CollectionTreeNode[]> {
  const rows = await services.db
    .select({ id: collections.id, parentId: collections.parentId, name: collections.name })
    .from(collections)
    .where(isNull(collections.archivedAt))
    .orderBy(asc(collections.name));
  const levels = await checker.collectionLevels(rows.map((row) => row.id));
  const out: CollectionTreeNode[] = [];
  for (const row of rows) {
    const path = await checker.collectionPath(row.id);
    if (path.some((node) => node.archivedAt !== null)) continue;
    const owner = path.at(-1)?.ownerId ?? null;
    // Administrators may open anyone's personal collection, but the tree shows only their own.
    if (owner !== null && owner !== subject.userId) continue;
    const level = levels.get(row.id) ?? "none";
    if (!contentAllows(level, "view")) continue;
    out.push({
      id: row.id,
      name: row.name,
      parentId: row.parentId,
      personalOwnerId: owner,
      canEdit: level === "edit",
    });
  }
  return out;
}

/**
 * What a collection holds and the subject may see, a part at a time, in
 * the order asked: by name (collections first, either way), by kind
 * (collections, dashboards, questions, each by name), or by when each last
 * changed; rising unless `direction` is `desc`. Ties go by id, so the order
 * is total and a part never repeats or skips what another gave.
 */
export async function collectionItems(
  services: Services,
  checker: AccessChecker,
  id: string,
  page: {
    cursor?: string | undefined;
    limit?: number | undefined;
    sort?: CollectionSort | undefined;
    direction?: CollectionSortDirection | undefined;
  },
): Promise<Part<Item>> {
  await require(checker, id, "view");
  const sort = page.sort ?? "name";
  const direction = page.direction ?? "asc";
  const keyOf = (type: "collection" | "dashboard" | "question"): KeyPart[] => {
    const table =
      type === "collection" ? collections : type === "dashboard" ? dashboards : questions;
    // Each order is served by an index of the kind's table on (place, key, id).
    const name = byBytes(table.sortKey);
    const rowId = sql`${table.id}`;
    switch (sort) {
      case "name":
        return [
          {
            expr: sql`0`,
            constant: type === "collection" ? 0 : 1,
            kind: "number",
            direction: "asc",
          },
          { expr: name, kind: "text", direction },
          { expr: rowId, kind: "text", direction },
        ];
      case "type":
        return [
          { expr: sql`0`, constant: KIND_RANK[type], kind: "number", direction },
          { expr: name, kind: "text", direction: "asc" },
          { expr: rowId, kind: "text", direction: "asc" },
        ];
      case "updated":
        return [
          { expr: sql`${table.updatedAt}`, kind: "instant", direction },
          { expr: rowId, kind: "text", direction },
        ];
    }
  };
  return judgedPart({
    parts: keyOf("collection"),
    sources: [
      listedSource(
        services,
        "collection",
        and(eq(collections.parentId, id), isNull(collections.archivedAt)),
        keyOf("collection"),
      ),
      listedSource(
        services,
        "dashboard",
        and(eq(dashboards.collectionId, id), isNull(dashboards.archivedAt)),
        keyOf("dashboard"),
      ),
      listedSource(
        services,
        "question",
        and(eq(questions.collectionId, id), isNull(questions.archivedAt)),
        keyOf("question"),
      ),
    ],
    cursor: page.cursor,
    limit: page.limit ?? DEFAULT_PART,
    judge: (rows) => judgeRows(services, checker, rows),
    seal: cursorSeal(services.secrets, checker.subject, `items:${id}:${sort}:${direction}`),
  });
}

/** Where each kind comes when a collection's items are in order of kind. */
const KIND_RANK = { collection: 0, dashboard: 1, question: 2 } as const;

/**
 * Refuses unless the subject may put things in a collection: it exists, it
 * is not in the trash, and they have `edit` on it. Call it with a checker
 * bound to the transaction that puts them there.
 */
export async function requireWritableCollection(checker: AccessChecker, id: string): Promise<void> {
  requireAction(await collectionFacts(checker, id), "edit");
}

export async function createCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  input: { name: string; description?: string | null; parentId: string },
): Promise<Collection> {
  const now = services.clock.now();
  const id = newId(now.getTime());
  await services.db.transaction(async (tx) => {
    await lockCollectionTree(tx, "shared");
    const decide = accessFor({ db: tx }, checker.subject);
    await requireWritableCollection(decide, input.parentId);
    // The parent's path holds the top (depth 0) and the parent: its length is the new depth.
    const path = await decide.collectionPath(input.parentId);
    if (path.length > MAX_COLLECTION_DEPTH) throw tooDeep();
    await tx.insert(collections).values({
      id,
      parentId: input.parentId,
      ownerId: null,
      personalOwnerId: path.at(-1)?.ownerId ?? null,
      name: input.name,
      sortKey: nameSortKey(input.name),
      description: input.description ?? null,
      createdBy: actor.subject.userId,
      createdAt: now,
      updatedAt: now,
    });
    await audit(services, tx, actor, {
      action: "collection.create",
      entityType: "collection",
      entityId: id,
      details: { parentId: input.parentId },
    });
  });
  return describeCollection(services, accessFor(services, checker.subject), id);
}

/**
 * Reads a collection's row under a lock for the rest of the transaction and
 * refuses when it changed since `revision`.
 */
async function lockCurrent(tx: Executor, id: string, revision: number) {
  const [row] = await tx
    .select({ revision: collections.revision, parentId: collections.parentId })
    .from(collections)
    .where(eq(collections.id, id))
    .for("update");
  if (!row) throw new NoviError("not-found", NOT_FOUND);
  if (row.revision !== revision) throw new NoviError("conflict", STALE);
  return row;
}

/**
 * Runs one change to a collection in its own transaction: the tree's lock,
 * the collection's row locked against `revision`, and a checker that reads
 * as the transaction does. The change raises the revision.
 */
async function changeCollection(
  services: Services,
  checker: AccessChecker,
  id: string,
  revision: number,
  tree: "shared" | "exclusive",
  change: (
    tx: Executor,
    decide: AccessChecker,
    current: { parentId: string | null },
  ) => Promise<Record<string, unknown>>,
): Promise<Collection> {
  await services.db.transaction(async (tx) => {
    await lockCollectionTree(tx, tree);
    const current = await lockCurrent(tx, id, revision);
    const set = await change(tx, accessFor({ db: tx }, checker.subject), current);
    await tx
      .update(collections)
      .set({ ...set, revision: sql`${collections.revision} + 1` })
      .where(eq(collections.id, id));
  });
  return describeCollection(services, accessFor(services, checker.subject), id);
}

/**
 * Renames a collection or changes its description: only what is sent is
 * written, over the revision the client read.
 */
export function updateCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  changes: { revision: number; name?: string | undefined; description?: string | null | undefined },
): Promise<Collection> {
  const { revision, ...fields } = changes;
  return changeCollection(services, checker, id, revision, "shared", async (tx, decide) => {
    requireAction(await collectionFacts(decide, id), "rename");
    await audit(services, tx, actor, {
      action: "collection.update",
      entityType: "collection",
      entityId: id,
      details: { changed: Object.keys(fields) },
    });
    return {
      ...(fields.name !== undefined
        ? { name: fields.name, sortKey: nameSortKey(fields.name) }
        : {}),
      ...(fields.description !== undefined ? { description: fields.description } : {}),
      updatedAt: services.clock.now(),
    };
  });
}

export function moveCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  input: { revision: number; parentId: string },
): Promise<Collection> {
  const { parentId } = input;
  return changeCollection(
    services,
    checker,
    id,
    input.revision,
    "exclusive",
    async (tx, decide, current) => {
      requireAction(await collectionFacts(decide, id), "move");
      await requireWritableCollection(decide, parentId);
      const destination = await decide.collectionPath(parentId);
      if (destination.some((step) => step.id === id)) {
        throw new NoviError("invalid-request", "A collection cannot go inside itself.");
      }
      if (destination.length + (await heightBelow(tx, id)) > MAX_COLLECTION_DEPTH) {
        throw tooDeep();
      }
      // What it holds goes with it into the tree it now is in.
      const personalOwner = destination.at(-1)?.ownerId ?? null;
      if (personalOwner !== ((await decide.collectionPath(id)).at(-1)?.ownerId ?? null)) {
        await setPersonalOwner(tx, id, personalOwner);
      }
      await audit(services, tx, actor, {
        action: "collection.move",
        entityType: "collection",
        entityId: id,
        details: { from: current.parentId, to: parentId },
      });
      return { parentId, updatedAt: services.clock.now() };
    },
  );
}

export function trashCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
): Promise<Collection> {
  return changeCollection(services, checker, id, revision, "exclusive", async (tx, decide) => {
    requireAction(await collectionFacts(decide, id), "trash");
    await audit(services, tx, actor, {
      action: "collection.trash",
      entityType: "collection",
      entityId: id,
    });
    return { archivedAt: services.clock.now(), archivedBy: actor.subject.userId };
  });
}

export function restoreCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  revision: number,
): Promise<Collection> {
  return changeCollection(services, checker, id, revision, "exclusive", async (tx, decide) => {
    requireAction(await collectionFacts(decide, id), "restore");
    await audit(services, tx, actor, {
      action: "collection.restore",
      entityType: "collection",
      entityId: id,
    });
    return { archivedAt: null, archivedBy: null, updatedAt: services.clock.now() };
  });
}
