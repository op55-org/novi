import { isNoviError, type MovePreview } from "@novi/core";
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
      const input = { revision: null, parentId: to };
      await moveCollection(services, checker, actor, id, input, { decideOnly: true });
    } else {
      const move = kind === "dashboard" ? moveDashboard : moveQuestion;
      const input = { revision: null, collectionId: to };
      await move(services, checker, actor, id, input, { decideOnly: true });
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
        ? await dataAudience(services, checker, to, await questionsOf(services, kind, id))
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

/** A question, or the questions a dashboard's cards show, by id. */
async function questionsOf(
  services: Pick<Services, "db">,
  kind: "dashboard" | "question",
  id: string,
): Promise<string[]> {
  if (kind === "question") return [id];
  const shown = await services.db
    .selectDistinct({ id: dashboardCards.questionId })
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, id), isNotNull(dashboardCards.questionId)));
  return shown.flatMap((card) => (card.id ? [card.id] : []));
}

/** The questions a dashboard's cards show that are in someone's own items and that the person may see. */
async function alongWith(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  dashboardId: string,
  to: string,
): Promise<MovePreview["questions"]> {
  const ids = await questionsOf(services, "dashboard", dashboardId);
  if (ids.length === 0) return [];
  const rows = await services.db
    .select({ question: questions, owner: { id: users.id, name: users.name } })
    .from(questions)
    .innerJoin(collections, eq(collections.id, questions.collectionId))
    .innerJoin(users, eq(users.id, collections.personalOwnerId))
    .where(inIds(questions.id, ids));
  const out: MovePreview["questions"] = [];
  for (const { question, owner } of rows) {
    if (!(await canSeeQuestion(services, checker, question))) continue;
    const { id, name, revision } = question;
    out.push({
      id,
      name,
      revision,
      owner,
      offered: owner.id === actor.subject.userId,
      ownerCanOpen: await ownerCanOpen(services, owner.id, to),
      allowed: (await decided(services, checker, actor, "question", id, to)) === null,
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
