import {
  ADMIN_GROUP_ID,
  EVERYONE_GROUP_ID,
  type InvitationAccess,
  NoviError,
  newId,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import { collections, groups } from "../db/schema.ts";
import { isAdministrator, type UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { type AccessChecker, accessFor } from "./checker.ts";

/**
 * What an invitation gives on the shared root collection: the level a
 * person invited into `groupIds` has there, in Everyone and those groups,
 * asked of the checker that will decide their own reads, for a person
 * with those groups and nothing else of their own (administrators, when
 * Administrators is among them). Said to administrators, who invite and
 * who see every grant; refused to anyone else, so no one learns from it
 * what the permissions page would not show them. A group that does not
 * exist is refused, as the invitation itself refuses it.
 */
export async function invitationAccess(
  services: Services,
  checker: AccessChecker,
  groupIds: readonly string[],
): Promise<InvitationAccess> {
  if (!isAdministrator(checker.subject)) {
    throw new NoviError("forbidden", "Only administrators invite people.");
  }
  const chosen = [...new Set(groupIds)].filter((id) => id !== EVERYONE_GROUP_ID);
  if (chosen.length > 0) {
    const found = await services.db
      .select({ id: groups.id })
      .from(groups)
      .where(inIds(groups.id, chosen));
    if (found.length !== chosen.length) {
      throw new NoviError("invalid-request", "One of the chosen groups does not exist.");
    }
  }
  const [root] = await services.db
    .select({ name: collections.name })
    .from(collections)
    .where(eq(collections.id, ROOT_COLLECTION_ID));
  if (!root) throw new NoviError("not-found", "There is no shared collection.");
  const memberOf = new Set([EVERYONE_GROUP_ID, ...chosen]);
  const invited: UserSubject = {
    type: "user",
    // Nobody's: the person invited has no account yet, nor anything of their own.
    userId: newId(),
    email: "",
    name: "",
    groupIds: memberOf,
    isAdmin: memberOf.has(ADMIN_GROUP_ID),
    attributes: {},
    personalCollectionId: newId(),
    sessionId: null,
    invocation: null,
  };
  return {
    collection: { id: ROOT_COLLECTION_ID, name: root.name },
    level: await accessFor(services, invited).collectionLevel(ROOT_COLLECTION_ID),
  };
}
