import {
  type Collection,
  type CollectionCrumb,
  type CollectionSort,
  type CollectionSortDirection,
  type CollectionNode as CollectionTreeNode,
  compareSortKeys,
  type Item,
  NoviError,
  nameSortKey,
  newId,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  actionsOf,
  type ContentAction,
  type ContentFacts,
  isTrashed,
  requireAction,
  requireMove,
} from "../access/actions.ts";
import { type AccessChecker, accessFor, contentAllows, unseen } from "../access/checker.ts";
import { collectionAllows } from "../access/statements.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { cursorSeal, judgedPart, type KeyPart, type Part, readKeyed } from "../db/pages.ts";
import { byBytes, collections, dashboards, questions } from "../db/schema.ts";
import { type ChangeMode, changeOrDecide, treeChange } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit, auditAll } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { Decided } from "./decided.ts";
import {
  DEFAULT_PART,
  judgeRows,
  KIND_RANK,
  listedSource,
  placeAllows,
  readsAllow,
} from "./items.ts";
import { collectionFacts, collectionTrash, intoOf, makingOf } from "./placement.ts";
import { writePlacedRevision } from "./revisions.ts";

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

const STALE =
  "Someone changed this collection since you opened it. Look at their changes, then make yours again.";

/**
 * How deep collections may nest below the top of their tree (the root, or
 * a personal collection). The top is at depth 0.
 */
export const MAX_COLLECTION_DEPTH = 30;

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
 * Records the place of a collection that moved, and of everything below
 * it: each one's path, now under `parentPath`, and whose personal tree it
 * is in, when that changed. Run under the tree's exclusive lock.
 */
async function setPlace(
  tx: Executor,
  id: string,
  parentPath: readonly string[],
  owner: { from: string | null; to: string | null },
): Promise<void> {
  // Each path below keeps its part from the moved collection down, after its new parent's.
  await tx.execute(sql`
    with recursive below as (
      select id from collections where id = ${id}::uuid
      union
      select c.id from collections c join below b on c.parent_id = b.id
    )
    update collections
    set path = ${sql.param([...parentPath])}::uuid[] || path[array_position(path, ${id}::uuid):]
    ${owner.from === owner.to ? sql`` : sql`, personal_owner_id = ${owner.to}::uuid`}
    where id in (select id from below)`);
}

/** A collection as the API returns it. */
async function describeCollection(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  id: string,
): Promise<Collection> {
  const path = await checker.collectionPath(id);
  const node = path[0];
  if (!node) throw unseen("collection");
  const [row] = await services.db
    .select({ description: collections.description, revision: collections.revision })
    .from(collections)
    .where(eq(collections.id, id));
  const facts = await collectionFacts(checker, id);
  const audience = (await checker.collectionAudiences([id])).get(id);
  return {
    id,
    name: node.name,
    description: row?.description ?? null,
    parentId: node.parentId,
    personalOwnerId: path.at(-1)?.ownerId ?? null,
    path: await collectionCrumbs(checker, id),
    archived: isTrashed(facts.trash),
    revision: row?.revision ?? 1,
    actions: actionsOf(facts),
    audience: audience ?? { kind: "groups", groups: [], more: 0 },
  };
}

/**
 * The collections above one, from the top of its tree down to the one it
 * is in. One the person may not see is there without its name.
 */
export async function collectionCrumbs(
  checker: AccessChecker,
  id: string,
): Promise<CollectionCrumb[]> {
  const path = await checker.collectionPath(id);
  return Promise.all(
    path
      .slice(1)
      .reverse()
      .map(async (step) => ({
        id: step.id,
        name: contentAllows(await checker.collectionLevel(step.id), "view") ? step.name : null,
      })),
  );
}

/** Refuses unless the collection exists and the subject may see it. */
async function requireSeen(checker: AccessChecker, id: string) {
  const path = await checker.collectionPath(id);
  if (path.length === 0) throw unseen("collection");
  await checker.requireCollection(id, "view");
  return path;
}

export async function getCollection(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  id: string,
): Promise<Collection> {
  await requireSeen(checker, id);
  return describeCollection(services, checker, id);
}

/**
 * The tree's nodes for collections the subject may see, each saying whether
 * it holds one they may see that is not in the trash, decided in one
 * statement from the access module's reach (`access/statements.ts`).
 */
export async function treeNodes(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  rows: readonly { id: string; name: string; parentId: string | null }[],
): Promise<CollectionTreeNode[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const seen = collectionAllows(await checker.contentReach("view"), {
    path: sql`c.path`,
    personalOwnerId: sql`c.personal_owner_id`,
  });
  // Whether each holds one the person may see, decided in the statement: one they may not see
  // is not counted.
  const holding = new Set(
    rowsOf(
      await services.db.execute(sql`
        select p.id::text as id from unnest(${sql.param(ids)}::uuid[]) as p(id)
        where exists (
          select 1 from collections c
          where c.parent_id = p.id and c.archived_at is null and ${seen})`),
    ).map((row) => String(row.id)),
  );
  const levels = await checker.collectionLevels(ids);
  const audiences = await checker.collectionAudiences(ids);
  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      name: row.name,
      parentId: row.parentId,
      personalOwnerId: (await checker.collectionPath(row.id)).at(-1)?.ownerId ?? null,
      canEdit: levels.get(row.id) === "edit",
      hasChildren: holding.has(row.id),
      audience: audiences.get(row.id) ?? { kind: "groups", groups: [], more: 0 },
    })),
  );
}

/**
 * The tops of the tree as the subject may see it, not in the trash: the
 * root, each collection they may see whose parent they may not (one their
 * groups have a grant on, so as many as there are grants), and their own
 * personal collection. Other people's personal collections are never read.
 */
export const collectionTops = (
  services: Pick<Services, "db">,
  checker: AccessChecker,
): Promise<{ collections: CollectionTreeNode[]; canAddShared: boolean }> =>
  onSteadyAccess(checker, () => collectionTopsOnce(services, checker));

async function collectionTopsOnce(
  services: Pick<Services, "db">,
  checker: AccessChecker,
): Promise<{ collections: CollectionTreeNode[]; canAddShared: boolean }> {
  const { subject } = checker;
  if (subject.type !== "user") return { collections: [], canAddShared: false };
  const granted = checker.isAdmin
    ? []
    : rowsOf(
        await services.db.execute(sql`
          select distinct g.collection_id::text as id from content_grants g
          join collections c on c.id = g.collection_id
          where g.group_id = any(${sql.param([...subject.groupIds])}::uuid[])
            and g.level <> 'none' and c.archived_at is null and c.personal_owner_id is null`),
      ).map((row) => String(row.id));
  const [own] = await services.db
    .select({ id: collections.id })
    .from(collections)
    .where(eq(collections.ownerId, subject.userId));
  const candidates = [...new Set([ROOT_COLLECTION_ID, ...granted])];
  const levels = await checker.collectionLevels(candidates);
  const tops: { id: string; name: string; parentId: string | null }[] = [];
  // A shared collection takes on its level only where a grant of theirs is: one of these, or none.
  let canAddShared = checker.isAdmin;
  for (const id of candidates) {
    const path = await checker.collectionPath(id);
    const node = path[0];
    if (!node || path.some((step) => step.archivedAt !== null)) continue;
    if (levels.get(id) === "edit") canAddShared = true;
    if (!contentAllows(levels.get(id) ?? "none", "view")) continue;
    if (
      node.parentId !== null &&
      contentAllows(await checker.collectionLevel(node.parentId), "view")
    ) {
      continue;
    }
    tops.push({ id: node.id, name: node.name, parentId: node.parentId });
  }
  // The root first, then the others by name.
  tops.sort((a, b) =>
    a.id === ROOT_COLLECTION_ID
      ? -1
      : b.id === ROOT_COLLECTION_ID
        ? 1
        : compareSortKeys(nameSortKey(a.name), nameSortKey(b.name)) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  if (own) {
    const [node] = await checker.collectionPath(own.id);
    if (node) tops.push({ id: node.id, name: node.name, parentId: null });
  }
  return { collections: await treeNodes(services, checker, tops), canAddShared };
}

/**
 * The collections in one that the subject may see, not in the trash, by
 * name, a part at a time; nothing for one in the trash.
 */
export const collectionChildren = (
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  id: string,
  page: { cursor?: string | undefined; limit?: number | undefined },
): Promise<Part<CollectionTreeNode>> =>
  onSteadyAccess(checker, () => collectionChildrenOnce(services, checker, id, page));

async function collectionChildrenOnce(
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  id: string,
  page: { cursor?: string | undefined; limit?: number | undefined },
): Promise<Part<CollectionTreeNode>> {
  await requireSeen(checker, id);
  if (isTrashed(await collectionTrash(checker, id))) return { items: [], nextCursor: null };
  const parts: KeyPart[] = [
    { expr: byBytes(collections.sortKey), kind: "text", direction: "asc" },
    { expr: sql`${collections.id}`, kind: "text", direction: "asc" },
  ];
  type Row = { id: string; name: string; parentId: string | null };
  const seen = await placeAllows(checker, "collection", "view");
  return judgedPart<Row, CollectionTreeNode>({
    parts,
    sources: [
      (cursor, limit) =>
        readKeyed<Row>(
          services.db,
          collections,
          { id: collections.id, name: collections.name, parentId: collections.parentId },
          parts,
          and(eq(collections.parentId, id), isNull(collections.archivedAt), seen),
          cursor,
          limit,
        ),
    ],
    cursor: page.cursor,
    limit: page.limit ?? DEFAULT_PART,
    judge: async (rows) => {
      const levels = await checker.collectionLevels(rows.map((row) => row.id));
      const visible = rows.filter((row) => contentAllows(levels.get(row.id) ?? "none", "view"));
      const nodes = new Map(
        (await treeNodes(services, checker, visible)).map((node) => [node.id, node]),
      );
      return rows.map((row) => nodes.get(row.id) ?? null);
    },
    seal: cursorSeal(services.secrets, checker.subject, `children:${id}`),
  });
}

/** One collection as the tree lists it; one in the trash is not listed, so it is not there. */
export const collectionNode = (
  services: Pick<Services, "db">,
  checker: AccessChecker,
  id: string,
): Promise<CollectionTreeNode> =>
  onSteadyAccess(checker, async () => {
    const [row] = await requireSeen(checker, id);
    if (!row || isTrashed(await collectionTrash(checker, id))) throw unseen("collection");
    const [node] = await treeNodes(services, checker, [row]);
    if (!node) throw unseen("collection");
    return node;
  });

/**
 * What a collection holds and the subject may see, a part at a time, in
 * the order asked: by name (collections first, either way), by kind
 * (collections, dashboards, questions, each by name), or by when each last
 * changed; rising unless `direction` is `desc`. Ties go by id, so the order
 * is total and a part never repeats or skips what another gave.
 */
export const collectionItems = (
  services: Services,
  checker: AccessChecker,
  id: string,
  page: ItemsPage,
): Promise<Part<Item>> =>
  onSteadyAccess(checker, () => collectionItemsOnce(services, checker, id, page));

/** Which part of a collection's items, in which order. */
interface ItemsPage {
  cursor?: string | undefined;
  limit?: number | undefined;
  sort?: CollectionSort | undefined;
  direction?: CollectionSortDirection | undefined;
}

async function collectionItemsOnce(
  services: Services,
  checker: AccessChecker,
  id: string,
  page: ItemsPage,
): Promise<Part<Item>> {
  await requireSeen(checker, id);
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
  // What the person may not see is not read: a collection with grants of its own, and a
  // question on data they may not see. Dashboards are seen as the collection is.
  return judgedPart({
    parts: keyOf("collection"),
    sources: [
      listedSource(
        services,
        "collection",
        and(
          eq(collections.parentId, id),
          isNull(collections.archivedAt),
          await placeAllows(checker, "collection", "view"),
        ),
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
        and(
          eq(questions.collectionId, id),
          isNull(questions.archivedAt),
          await readsAllow(checker, "view"),
        ),
        keyOf("question"),
      ),
    ],
    cursor: page.cursor,
    limit: page.limit ?? DEFAULT_PART,
    judge: (rows) => judgeRows(services, checker, rows),
    seal: cursorSeal(services.secrets, checker.subject, `items:${id}:${sort}:${direction}`),
  });
}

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
  await treeChange(services.db, "shared", async (tx) => {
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
      path: [...path.map((node) => node.id).reverse(), id],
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
 * Runs one change to a collection in its own transaction: the tree's lock,
 * the collection's row locked, and a checker that reads as the transaction
 * does. Access is decided first: someone who may not see the collection is
 * answered as for one that does not exist, and someone who may not change
 * it is told so, before its revision is compared; then the revision the
 * client read, then the action. The change raises the revision.
 */
async function changeCollection(
  services: Services,
  checker: AccessChecker,
  id: string,
  revision: number | null,
  tree: "shared" | "exclusive",
  action: ContentAction,
  change: (
    tx: Executor,
    decide: AccessChecker,
    current: { parentId: string | null },
    facts: ContentFacts,
  ) => Promise<Record<string, unknown>>,
  mode: ChangeMode = "change",
): Promise<Collection> {
  await changeOrDecide(services.db, mode, tree, async (tx) => {
    const read = tx
      .select({ revision: collections.revision, parentId: collections.parentId })
      .from(collections)
      .where(eq(collections.id, id));
    const [current] = mode === "decide" ? await read : await read.for("update");
    if (!current) throw unseen("collection");
    const decide = accessFor({ db: tx }, checker.subject);
    const facts = await collectionFacts(decide, id);
    if (!contentAllows(facts.level, "edit")) requireAction(facts, action);
    if (revision !== null && current.revision !== revision) throw new NoviError("conflict", STALE);
    requireAction(facts, action);
    const set = await change(tx, decide, current, facts);
    await tx
      .update(collections)
      .set({ ...set, revision: sql`${collections.revision} + 1` })
      .where(eq(collections.id, id));
  });
  return describeCollection(services, accessFor(services, checker.subject), id);
}

/**
 * Refuses to put a collection in a personal tree when it, or one it holds,
 * carries grants: a personal collection is its owner's whatever the
 * grants, so the move would take that sharing away. Someone who may change
 * the grants takes them off first.
 */
async function requireNoSharingInto(
  decide: AccessChecker,
  id: string,
  destination: readonly { ownerId: string | null }[],
): Promise<void> {
  if (destination.at(-1)?.ownerId === null || destination.length === 0) return;
  if (await decide.carriesGrants(id)) {
    throw new NoviError(
      "invalid-request",
      "This collection has its own sharing, or holds a collection that does. Remove that sharing before making it personal.",
    );
  }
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
  return changeCollection(services, checker, id, revision, "shared", "rename", async (tx) => {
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

/**
 * Moves a collection, with everything in it, into another. With
 * `decideOnly`, decides it on a plain read, takes no lock, and writes
 * nothing (a move's account, `moves.ts`).
 */
export function moveCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  input: { revision: number | null; parentId: string },
  options: { decideOnly?: boolean } = {},
): Promise<Collection> {
  const { parentId } = input;
  return changeCollection(
    services,
    checker,
    id,
    input.revision,
    "exclusive",
    "move",
    async (tx, decide, current, facts) => {
      await requireWritableCollection(decide, parentId);
      const destination = await decide.collectionPath(parentId);
      if (destination.some((step) => step.id === id)) {
        throw new NoviError("invalid-request", "A collection cannot go inside itself.");
      }
      await requireNoSharingInto(decide, id, destination);
      if (destination.length + (await heightBelow(tx, id)) > MAX_COLLECTION_DEPTH) {
        throw tooDeep();
      }
      requireMove(
        facts,
        await makingOf(tx, decide, "collection", id, id),
        await intoOf(decide, parentId),
      );
      if (options.decideOnly) throw new Decided();
      // What it holds goes with it into the tree it now is in.
      await setPlace(tx, id, destination.map((node) => node.id).reverse(), {
        from: (await decide.collectionPath(id)).at(-1)?.ownerId ?? null,
        to: destination.at(-1)?.ownerId ?? null,
      });
      await audit(services, tx, actor, {
        action: "collection.move",
        entityType: "collection",
        entityId: id,
        details: { from: current.parentId, to: parentId },
      });
      return { parentId, updatedAt: services.clock.now() };
    },
    options.decideOnly ? "decide" : "change",
  );
}

/**
 * Moves everything a collection holds into another, in a transaction that
 * holds the tree's lock alone: a removed person's own items, into the place
 * an administrator chose (`identity/removal.ts`). What is in the trash goes
 * along and stays in the trash. The collection emptied is left where it is.
 */
export async function moveContents(
  services: Services,
  tx: Executor,
  decide: AccessChecker,
  actor: Actor & { subject: UserSubject },
  from: string,
  to: string,
): Promise<void> {
  await requireWritableCollection(decide, to);
  const destination = await decide.collectionPath(to);
  if (destination.some((step) => step.id === from)) {
    throw new NoviError("invalid-request", "Choose a collection that is not among these items.");
  }
  // What `from` holds directly comes to the depth of the destination's own children.
  if (destination.length + (await heightBelow(tx, from)) - 1 > MAX_COLLECTION_DEPTH) {
    throw tooDeep();
  }
  const now = services.clock.now();
  const userId = actor.subject.userId;
  const owner = {
    from: (await decide.collectionPath(from)).at(-1)?.ownerId ?? null,
    to: destination.at(-1)?.ownerId ?? null,
  };
  const path = destination.map((node) => node.id).reverse();
  const moved = await tx
    .update(collections)
    .set({ parentId: to, revision: sql`${collections.revision} + 1`, updatedAt: now })
    .where(eq(collections.parentId, from))
    .returning({ id: collections.id });
  for (const { id } of moved) await setPlace(tx, id, path, owner);
  const placed = {
    collectionId: to,
    updatedBy: userId,
    updatedAt: now,
  };
  const boards = await tx
    .update(dashboards)
    .set({ ...placed, revision: sql`${dashboards.revision} + 1` })
    .where(eq(dashboards.collectionId, from))
    .returning({
      id: dashboards.id,
      revision: dashboards.revision,
      collectionId: dashboards.collectionId,
      archivedAt: dashboards.archivedAt,
    });
  for (const row of boards) await writePlacedRevision(services, tx, "dashboard", row, userId);
  const asked = await tx
    .update(questions)
    .set({ ...placed, revision: sql`${questions.revision} + 1` })
    .where(eq(questions.collectionId, from))
    .returning({
      id: questions.id,
      revision: questions.revision,
      collectionId: questions.collectionId,
      archivedAt: questions.archivedAt,
    });
  for (const row of asked) await writePlacedRevision(services, tx, "question", row, userId);
  const event = (entityType: "collection" | "dashboard" | "question", id: string) => ({
    action: `${entityType}.move` as const,
    entityType,
    entityId: id,
    details: { from, to },
  });
  await auditAll(services, tx, actor, [
    ...asked.map(({ id }) => event("question", id)),
    ...boards.map(({ id }) => event("dashboard", id)),
    ...moved.map(({ id }) => event("collection", id)),
  ]);
}

export function trashCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
): Promise<Collection> {
  return changeCollection(services, checker, id, revision, "exclusive", "trash", async (tx) => {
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
  return changeCollection(
    services,
    checker,
    id,
    revision,
    "exclusive",
    "restore",
    async (tx, decide, current) => {
      if (current.parentId !== null) {
        await requireNoSharingInto(decide, id, await decide.collectionPath(current.parentId));
      }
      await audit(services, tx, actor, {
        action: "collection.restore",
        entityType: "collection",
        entityId: id,
      });
      return { archivedAt: null, archivedBy: null, updatedAt: services.clock.now() };
    },
  );
}
