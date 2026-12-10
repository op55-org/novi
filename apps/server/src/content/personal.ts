import { nameSortKey, newId } from "@novi/core";
import { eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { collections } from "../db/schema.ts";

/** The name of a person's personal collection, as others (administrators) see it. */
export const personalCollectionName = (name: string): string => `${name}'s personal collection`;

/** Makes a person's personal collection; every user has exactly one, made with them. */
export async function createPersonalCollection(
  executor: Executor,
  now: Date,
  user: { id: string; name: string },
): Promise<string> {
  const id = newId(now.getTime());
  await executor.insert(collections).values({
    id,
    parentId: null,
    ownerId: user.id,
    personalOwnerId: user.id,
    path: [id],
    name: personalCollectionName(user.name),
    sortKey: nameSortKey(personalCollectionName(user.name)),
    createdBy: user.id,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

/** Keeps a personal collection's name in step with its owner's. */
export async function renamePersonalCollection(
  executor: Executor,
  now: Date,
  user: { id: string; name: string },
): Promise<void> {
  await executor
    .update(collections)
    .set({
      name: personalCollectionName(user.name),
      sortKey: nameSortKey(personalCollectionName(user.name)),
      updatedAt: now,
    })
    .where(eq(collections.ownerId, user.id));
}
