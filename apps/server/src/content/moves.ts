import { isNoviError, type MovePreview, type Query } from "@novi/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { type AccessChecker, accessFor, contentAllows, unseen } from "../access/checker.ts";
import { dataAudience } from "../access/readers.ts";
import { inIds } from "../db/arrays.ts";
import { collections, dashboardCards, dashboards, questions, users } from "../db/schema.ts";
import { loadUserSubject, type UserSubject } from "../identity/subject.ts";
import type { Actor, Services } from "../services.ts";
import { moveCollection } from "./collections.ts";
import { moveDashboard } from "./dashboards.ts";
import { Decided } from "./decided.ts";
import { intoOf } from "./placement.ts";
import { canSeeQuestion, moveQuestion } from "./questions.ts";

/**
 * Moves of collections, dashboards, and questions, and the account of one
 * a page asks for before moving (`previewMove`). The account is decided by
 * running the move itself as far as its decisions, which then stops it
 * before it writes anything: what it says is what the move would do.
 */

type Kind = "collection" | "dashboard" | "question";

/**
 * Runs a move as far as its decisions and undoes it: null when it would be
 * made, else the words it would be refused with.
 */
async function decided(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  kind: Kind,
  id: string,
  to: string,
): Promise<string | null> {
  try {
    if (kind === "collection") {
      await moveCollection(
        services,
        checker,
        actor,
        id,
        { revision: null, parentId: to },
        { decideOnly: true },
      );
    } else if (kind === "dashboard") {
      await moveDashboard(
        services,
        checker,
        actor,
        id,
        { revision: null, collectionId: to },
        { decideOnly: true },
      );
    } else {
      await moveQuestion(
        services,
        checker,
        actor,
        id,
        { revision: null, collectionId: to },
        { decideOnly: true },
      );
    }
    return null;
  } catch (error) {
    if (error instanceof Decided) return null;
    if (isNoviError(error)) return error.message;
    throw error;
  }
}

/** The collection that decides who may see a thing: itself, or where it is. */
async function placeOf(
  services: Pick<Services, "db">,
  kind: Kind,
  id: string,
): Promise<string | null> {
  if (kind === "collection") return id;
  const table = kind === "dashboard" ? dashboards : questions;
  const [row] = await services.db
    .select({ collectionId: table.collectionId })
    .from(table)
    .where(eq(table.id, id));
  return row?.collectionId ?? null;
}

/**
 * The account of moving a thing to collection `to`, decided as the move
 * is: whether the person may, why not, who can open it there, and for a
 * dashboard the questions in someone's own items its cards show, which may
 * move with it in the same request. Someone who may not see the thing is
 * answered as for one that does not exist.
 */
export async function previewMove(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  kind: Kind,
  id: string,
  to: string,
): Promise<MovePreview> {
  const place = await placeOf(services, kind, id);
  if (place === null || !contentAllows(await checker.collectionLevel(place), "view")) {
    throw unseen(kind);
  }
  const refusal = await decided(services, checker, actor, kind, id, to);
  const seesDestination = contentAllows(await checker.collectionLevel(to), "view");
  return {
    allowed: refusal === null,
    refusal,
    destination: {
      id: to,
      theirOwn: (await intoOf(checker, to)).theirOwn,
      audience: seesDestination ? await checker.collectionAudience(to) : null,
    },
    data:
      seesDestination && kind !== "collection"
        ? await dataAudience(services, checker, to, await queriesOf(services, kind, id))
        : null,
    owner: await ownerOf(services, checker, actor, place, to),
    questions: kind === "dashboard" ? await alongWith(services, checker, actor, id, to) : [],
  };
}

/**
 * Whose own items a thing in `place` is in, when someone's other than the
 * person's, with whether they can open `to`, as their own access decides.
 */
async function ownerOf(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  place: string,
  to: string,
): Promise<MovePreview["owner"]> {
  const ownerId = await checker.personalOwner(place);
  if (ownerId === null || ownerId === actor.subject.userId) return null;
  const [owner] = await services.db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, ownerId));
  if (!owner) return null;
  return { ...owner, canOpen: await ownerCanOpen(services, owner.id, to) };
}

/** Whether a person can open what is in collection `to`, as their own access decides. */
async function ownerCanOpen(services: Services, ownerId: string, to: string): Promise<boolean> {
  const subject = await loadUserSubject(services.db, ownerId, null);
  return (
    subject !== null &&
    contentAllows(await accessFor(services, subject).collectionLevel(to), "view")
  );
}

/** What a question reads, or what each question a dashboard's cards show reads. */
async function queriesOf(
  services: Pick<Services, "db">,
  kind: "dashboard" | "question",
  id: string,
): Promise<Query[]> {
  if (kind === "question") {
    const [row] = await services.db
      .select({ query: questions.query })
      .from(questions)
      .where(eq(questions.id, id));
    return row ? [row.query] : [];
  }
  const shown = await services.db
    .selectDistinct({ id: dashboardCards.questionId })
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, id), isNotNull(dashboardCards.questionId)));
  const ids = shown.flatMap((card) => (card.id ? [card.id] : []));
  if (ids.length === 0) return [];
  const rows = await services.db
    .select({ query: questions.query })
    .from(questions)
    .where(inIds(questions.id, ids));
  return rows.map((row) => row.query);
}

/** The questions a dashboard's cards show that are in someone's own items and that the person may see. */
async function alongWith(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  dashboardId: string,
  to: string,
): Promise<MovePreview["questions"]> {
  const shown = await services.db
    .selectDistinct({ id: dashboardCards.questionId })
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, dashboardId), isNotNull(dashboardCards.questionId)));
  const ids = shown.flatMap((card) => (card.id ? [card.id] : []));
  if (ids.length === 0) return [];
  const rows = await services.db
    .select({
      id: questions.id,
      name: questions.name,
      revision: questions.revision,
      collectionId: questions.collectionId,
      personalOwnerId: collections.personalOwnerId,
    })
    .from(questions)
    .innerJoin(collections, eq(collections.id, questions.collectionId))
    .where(and(inIds(questions.id, ids), isNotNull(collections.personalOwnerId)));
  const ownerIds = [
    ...new Set(rows.flatMap((row) => (row.personalOwnerId ? [row.personalOwnerId] : []))),
  ];
  const owners = new Map(
    ownerIds.length === 0
      ? []
      : (
          await services.db
            .select({ id: users.id, name: users.name })
            .from(users)
            .where(inIds(users.id, ownerIds))
        ).map((user) => [user.id, user]),
  );
  const me = actor.subject.userId;
  const out: MovePreview["questions"] = [];
  for (const row of rows) {
    const owner = row.personalOwnerId ? owners.get(row.personalOwnerId) : undefined;
    if (!owner) continue;
    const [whole] = await services.db.select().from(questions).where(eq(questions.id, row.id));
    if (!whole || !(await canSeeQuestion(services, checker, whole))) continue;
    out.push({
      id: row.id,
      name: row.name,
      revision: row.revision,
      owner: { id: owner.id, name: owner.name },
      offered: owner.id === me,
      ownerCanOpen: await ownerCanOpen(services, owner.id, to),
      allowed: (await decided(services, checker, actor, "question", row.id, to)) === null,
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
