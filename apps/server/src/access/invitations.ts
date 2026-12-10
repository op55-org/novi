import {
  EVERYONE_GROUP_ID,
  type InvitationAccess,
  NoviError,
  ROOT_COLLECTION_ID,
  resolveContentLevel,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { collections, contentGrants } from "../db/schema.ts";
import { isAdministrator } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import type { AccessChecker } from "./checker.ts";

/**
 * What an invitation gives on the shared root collection: the level a
 * person invited has there while they are in Everyone and no other group,
 * decided by the rule that will decide their own reads
 * (`resolveContentLevel`; the root has no collection above it). Said to
 * administrators, who invite and who see every grant; refused to anyone
 * else, so no one learns from it what the permissions page would not show
 * them.
 */
export async function invitationAccess(
  services: Services,
  checker: AccessChecker,
): Promise<InvitationAccess> {
  if (!isAdministrator(checker.subject)) {
    throw new NoviError("forbidden", "Only administrators invite people.");
  }
  const grants = await services.db
    .select()
    .from(contentGrants)
    .where(eq(contentGrants.collectionId, ROOT_COLLECTION_ID));
  const [root] = await services.db
    .select({ name: collections.name })
    .from(collections)
    .where(eq(collections.id, ROOT_COLLECTION_ID));
  if (!root) throw new NoviError("not-found", "There is no shared collection.");
  return {
    collection: { id: ROOT_COLLECTION_ID, name: root.name },
    level: resolveContentLevel(grants, new Set([EVERYONE_GROUP_ID]), [ROOT_COLLECTION_ID]),
  };
}
