import {
  type Collection,
  type CollectionNode as CollectionTreeNode,
  type Item,
  NoviError,
  newId,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type AccessChecker, accessFor, contentAllows, refusal } from "../access/checker.ts";
import { collections, dashboards, questions } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { recordView, visibleItems } from "./items.ts";

/**
 * Collections: one shared tree under the root, and a personal tree per
 * person. Moving and trashing a collection needs `edit` on it and on the
 * collection it is in; the root and personal collections stay where they
 * are. A checker caches the paths it walked, so answers after a change use
 * a fresh one.
 */

const NOT_FOUND = "There is no such collection.";

/** The root, or a person's personal collection: fixed in place. */
const isTop = (node: { id: string; parentId: string | null }) =>
  node.id === ROOT_COLLECTION_ID || node.parentId === null;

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
    .select({ description: collections.description })
    .from(collections)
    .where(eq(collections.id, id));
  const levels = await checker.collectionLevels(path.map((step) => step.id));
  const level = levels.get(id) ?? "none";
  const parentLevel = node.parentId ? (levels.get(node.parentId) ?? "none") : "none";
  return {
    id,
    name: node.name,
    description: row?.description ?? null,
    parentId: node.parentId,
    personalOwnerId: path.at(-1)?.ownerId ?? null,
    path: path
      .slice(1)
      .reverse()
      .map((step) => ({ id: step.id, name: step.name })),
    archived: path.some((step) => step.archivedAt !== null),
    canEdit: level === "edit",
    canManage: !isTop(node) && level === "edit" && parentLevel === "edit",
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

/** What a collection holds and the subject may see: collections, then dashboards and questions. */
export async function collectionItems(
  services: Services,
  checker: AccessChecker,
  id: string,
): Promise<Item[]> {
  await require(checker, id, "view");
  const [children, dashboardRows, questionRows] = await Promise.all([
    services.db
      .select()
      .from(collections)
      .where(and(eq(collections.parentId, id), isNull(collections.archivedAt)))
      .orderBy(asc(collections.name)),
    services.db
      .select()
      .from(dashboards)
      .where(and(eq(dashboards.collectionId, id), isNull(dashboards.archivedAt)))
      .orderBy(asc(dashboards.name)),
    services.db
      .select()
      .from(questions)
      .where(and(eq(questions.collectionId, id), isNull(questions.archivedAt)))
      .orderBy(asc(questions.name)),
  ]);
  const items = await visibleItems(services, checker, {
    collections: children,
    dashboards: dashboardRows,
    questions: questionRows,
  });
  const order = { collection: 0, dashboard: 1, question: 1 } as const;
  return items.sort(
    (a, b) =>
      order[a.type] - order[b.type] ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
}

/** Refuses to put things in a collection that is in the trash. */
async function requireLive(checker: AccessChecker, id: string): Promise<void> {
  const path = await checker.collectionPath(id);
  if (path.some((node) => node.archivedAt !== null)) {
    throw new NoviError(
      "conflict",
      "That collection is in the trash. Restore it, or choose another collection.",
    );
  }
}

export async function createCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  input: { name: string; description?: string | null; parentId: string },
): Promise<Collection> {
  await require(checker, input.parentId, "edit");
  await requireLive(checker, input.parentId);
  const now = services.clock.now();
  const id = newId(now.getTime());
  await services.db.transaction(async (tx) => {
    await tx.insert(collections).values({
      id,
      parentId: input.parentId,
      ownerId: null,
      name: input.name,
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

export async function updateCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  changes: { name?: string; description?: string | null },
): Promise<Collection> {
  const [node] = await require(checker, id, "edit");
  if (node && node.ownerId !== null && changes.name !== undefined) {
    throw new NoviError("forbidden", "A personal collection is named after its owner.");
  }
  await services.db.transaction(async (tx) => {
    await tx
      .update(collections)
      .set({
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.description !== undefined ? { description: changes.description } : {}),
        updatedAt: services.clock.now(),
      })
      .where(eq(collections.id, id));
    await audit(services, tx, actor, {
      action: "collection.update",
      entityType: "collection",
      entityId: id,
      details: { changed: Object.keys(changes) },
    });
  });
  return describeCollection(services, accessFor(services, checker.subject), id);
}

/** Refuses to manage the root or a personal collection, or one the subject may not manage. */
async function requireManageable(checker: AccessChecker, id: string) {
  const path = await require(checker, id, "edit");
  const node = path[0]!;
  if (isTop(node)) {
    throw new NoviError(
      "forbidden",
      node.id === ROOT_COLLECTION_ID
        ? "The root collection cannot be moved or put in the trash."
        : "A personal collection cannot be moved or put in the trash.",
    );
  }
  const parentLevel = await checker.collectionLevel(node.parentId!);
  if (parentLevel !== "edit") throw refusal(parentLevel, "edit", "collection it is in");
  return node;
}

export async function moveCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  parentId: string,
): Promise<Collection> {
  const node = await requireManageable(checker, id);
  await require(checker, parentId, "edit");
  await requireLive(checker, parentId);
  const destination = await checker.collectionPath(parentId);
  if (destination.some((step) => step.id === id)) {
    throw new NoviError("invalid-request", "A collection cannot go inside itself.");
  }
  await services.db.transaction(async (tx) => {
    await tx
      .update(collections)
      .set({ parentId, updatedAt: services.clock.now() })
      .where(eq(collections.id, id));
    await audit(services, tx, actor, {
      action: "collection.move",
      entityType: "collection",
      entityId: id,
      details: { from: node.parentId, to: parentId },
    });
  });
  return describeCollection(services, accessFor(services, checker.subject), id);
}

export async function trashCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
): Promise<void> {
  const node = await requireManageable(checker, id);
  if (node.archivedAt !== null) return;
  await services.db.transaction(async (tx) => {
    await tx
      .update(collections)
      .set({ archivedAt: services.clock.now(), archivedBy: actor.subject.userId })
      .where(eq(collections.id, id));
    await audit(services, tx, actor, {
      action: "collection.trash",
      entityType: "collection",
      entityId: id,
    });
  });
}

export async function restoreCollection(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
): Promise<Collection> {
  const node = await requireManageable(checker, id);
  if (
    node.parentId !== null &&
    (await checker.collectionPath(node.parentId)).some((step) => step.archivedAt !== null)
  ) {
    throw new NoviError(
      "conflict",
      "The collection this one is in is in the trash too. Restore that one first.",
    );
  }
  await services.db.transaction(async (tx) => {
    await tx
      .update(collections)
      .set({ archivedAt: null, archivedBy: null, updatedAt: services.clock.now() })
      .where(eq(collections.id, id));
    await audit(services, tx, actor, {
      action: "collection.restore",
      entityType: "collection",
      entityId: id,
    });
  });
  return describeCollection(services, accessFor(services, checker.subject), id);
}

/**
 * Refuses unless the subject may put things in a collection: it exists, it
 * is not in the trash, and they have `edit` on it.
 */
export async function requireWritableCollection(checker: AccessChecker, id: string): Promise<void> {
  await require(checker, id, "edit");
  await requireLive(checker, id);
}
