import {
  type DashboardSnapshot,
  dashboardDocumentSchema,
  dashboardSnapshotSchema,
  type HistoryEntry,
  type HistoryTarget,
  isNoviError,
  NoviError,
  type OwnedQuestion,
  type PastVersion,
  type QuestionSnapshot,
  questionRoutes,
  questionSnapshotSchema,
  type RestoreVersion,
} from "@novi/core";
import { compareVersions, type HistoryNames, linkDestinations } from "@novi/query";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { actionsOf, requireAction } from "../access/actions.ts";
import { type AccessChecker, unseen } from "../access/checker.ts";
import { publishedVersions } from "../access/public-links.ts";
import { canSeeData, queryAccess } from "../access/query-access.ts";
import { cursorSeal, decodeCursor, encodeCursor } from "../db/pages.ts";
import { revisions, users } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { columnsFor } from "../pipeline/choices.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { resolveSources } from "../pipeline/sources.ts";
import type { Actor, Services } from "../services.ts";
import { cardQuestions, draftCards, loadDashboard, saveDashboard } from "./dashboards.ts";
import { nameFor } from "./personal.ts";
import { dashboardFacts, ownerDashboards, questionFacts } from "./placement.ts";
import { querySentence } from "./query-sentence.ts";
import { canSeeQuestion, loadQuestion, updateQuestion } from "./questions.ts";
import type { WithinChange } from "./save.ts";

type Snapshot = DashboardSnapshot | QuestionSnapshot;
const unavailable = () =>
  new NoviError("unsupported", "This version cannot be shown. Update Novi to open it.");
const missing = () =>
  new NoviError("not-found", "This version is no longer available. Open History again.");

/** Gate the whole history on the current thing, before inspecting a cursor or revision. */
async function current(services: Services, checker: AccessChecker, target: HistoryTarget) {
  const { id, kind } = target;
  if (kind === "dashboard") {
    const row = await loadDashboard(services.db, checker, id);
    const facts = await dashboardFacts(checker, row);
    if (facts.level === "none") throw unseen(kind);
    return { facts, revision: row.revision, place: row.collectionId };
  }
  const row = await loadQuestion(services.db, checker, id);
  if (!(await canSeeQuestion(services, checker, row))) throw unseen(kind);
  const owner = (await ownerDashboards(services.db, [row])).get(row.dashboardId ?? "");
  return {
    facts: await questionFacts(checker, row, owner),
    revision: row.revision,
    place: row.collectionId,
  };
}

function belongs({ kind, id }: HistoryTarget) {
  return and(eq(revisions.entityType, kind), eq(revisions.entityId, id));
}

function read(services: Services, target: HistoryTarget, before?: number, version?: number) {
  return services.db
    .select({
      revision: revisions.revision,
      at: revisions.createdAt,
      restoredFrom: revisions.restoredFrom,
      by: { id: users.id, name: users.name },
      automatic: revisions.automatic,
      snapshot: revisions.snapshot,
    })
    .from(revisions)
    .leftJoin(users, eq(users.id, revisions.createdBy))
    .where(
      and(
        belongs(target),
        before === undefined ? undefined : lt(revisions.revision, before),
        version === undefined ? undefined : eq(revisions.revision, version),
      ),
    )
    .orderBy(desc(revisions.revision));
}

type Row = Awaited<ReturnType<typeof read>>[number];

function stamp(row: Row) {
  return {
    revision: row.revision,
    by: row.by,
    ...(row.automatic ? { automatic: true as const } : {}),
    at: row.at.toISOString(),
    restoredFrom: row.restoredFrom?.toISOString() ?? null,
  };
}

/** Only the list can keep a row without its content. A direct read uses the ordinary refusal. */
async function readable(
  services: Services,
  checker: AccessChecker,
  kind: HistoryTarget["kind"],
  row: Row,
  listing: boolean,
): Promise<Snapshot | null> {
  const result = (kind === "question" ? questionSnapshotSchema : dashboardSnapshotSchema).safeParse(
    row.snapshot,
  );
  if (!result.success) return null;
  const snapshot = result.data;
  if ("query" in snapshot && !canSeeData(await queryAccess(services, checker, snapshot.query))) {
    if (!listing) throw unseen("question");
    return null;
  }
  return snapshot;
}

async function sentence(services: Services, checker: AccessChecker, question: QuestionSnapshot) {
  if (question.query.type === "native" && !question.query.tags.length) return null;
  try {
    const scope = scopeFor(services, checker);
    const graph = await resolveSources(scope, question.query, {
      rootScope: "all",
      trash: "read",
      resolve: ({ engine }) => ({
        functions: services.pipeline.functions,
        keyTypes: services.engines.get(engine)?.dialect?.keyTypes,
      }),
    });
    return querySentence(
      services,
      graph,
      question.query,
      graph.root.resolved,
      await scope.settings(),
    );
  } catch (error) {
    if (isNoviError(error)) return null;
    throw error;
  }
}

/** A page and one neighbour. Only names and protected settings need the current questions. */
export async function listHistory(
  services: Services,
  checker: AccessChecker,
  target: HistoryTarget,
  part: { limit?: number | undefined; cursor?: string | undefined },
) {
  const { revision } = await current(services, checker, target);
  const seal = cursorSeal(services.secrets, checker.subject, `history:${target.kind}:${target.id}`);
  const cursor = decodeCursor(
    [{ expr: sql`${revisions.revision}`, kind: "number", direction: "desc" }],
    part.cursor,
    seal,
  );
  const limit = Math.min(part.limit ?? 10, 10);
  const rows = await read(services, target, cursor ? Number(cursor[0]) : revision + 1).limit(
    limit + 1,
  );
  const snapshots: (Snapshot | null)[] = [];
  for (const row of rows) snapshots.push(await readable(services, checker, target.kind, row, true));
  const collections = new Set<string>();
  const ids = new Set<string>();
  const sentences = new Map<QuestionSnapshot, string | null>();
  const pairs = snapshots.slice(0, limit).map((after, i) => {
    const before = snapshots[i + 1];
    if (!before || !after || rows[i]?.revision !== Number(rows[i + 1]?.revision) + 1) return null;
    // Check only the cards whose content the comparison uses. A layout move of 200 cards needs none.
    compareVersions(before, after, {
      collection(id) {
        collections.add(id);
        return undefined;
      },
      question(card) {
        ids.add(card.questionId);
        return undefined;
      },
      sentence(q) {
        sentences.set(q, null);
        return null;
      },
    });
    return { before, after };
  });
  const places = new Map<string, string>();
  for (const [id, level] of await checker.collectionLevels([...collections])) {
    if (level === "none") continue;
    const [place] = await checker.collectionPath(id);
    if (place) places.set(id, nameFor(checker, place));
  }
  const { visible } = await cardQuestions(services, checker, [...ids], target.id);
  for (const question of sentences.keys())
    sentences.set(question, await sentence(services, checker, question));
  const names: HistoryNames = {
    collection: (id) => places.get(id),
    question(card, dashboard) {
      const shown = visible.get(card.questionId);
      if (!shown) return;
      const owned = dashboard.questions.find((q) => q.id === card.questionId);
      // A question that now reads other data cannot vouch for an old override.
      // Removing the last card archives the question without changing its content.
      const revision = shown.row.revision - (shown.row.archivedAt ? 1 : 0);
      if (
        owned
          ? shown.row.dashboardId !== target.id || revision !== owned.revision
          : shown.row.dashboardId !== null
      )
        return;
      return card.overrides?.title ?? shown.row.name;
    },
    sentence: (q) => sentences.get(q) ?? null,
  };
  const links = await publishedVersions(services.db, checker.subject, target);
  const entries = rows.slice(0, limit).map((row, i): HistoryEntry => {
    const pair = pairs[i];
    const snapshot = snapshots[i];
    return {
      ...stamp(row),
      available: !!snapshots[i],
      ...(snapshots[i] && links.has(row.revision) ? { links: links.get(row.revision) } : {}),
      ...(pair
        ? compareVersions(pair.before, pair.after, names)
        : {
            changes:
              row.revision === 1 && snapshot && "cards" in snapshot
                ? linkDestinations(snapshot.cards)
                : [],
            query: null,
          }),
    };
  });
  const last = entries.at(-1);
  return {
    entries,
    nextCursor: rows.length > limit && last ? encodeCursor([last.revision], seal) : null,
  };
}

async function one(
  services: Services,
  checker: AccessChecker,
  target: HistoryTarget,
  version: number,
) {
  const [row] = await read(services, target, undefined, version).limit(1);
  if (!row) throw missing();
  const snapshot = await readable(services, checker, target.kind, row, false);
  if (!snapshot) throw unavailable();
  return { row, snapshot };
}

/** Read exactly the pairs the dashboard names in one statement. Version 1 embeds them. */
async function ownQuestions(
  services: Services,
  checker: AccessChecker,
  id: string,
  snapshot: DashboardSnapshot,
  restore: boolean,
) {
  const wanted = snapshot.questions;
  const documents: OwnedQuestion[] = [];
  const hidden = new Map<string, string | undefined>();
  if (!wanted.length) return { documents, hidden };
  const today = await cardQuestions(
    services,
    checker,
    wanted.map((q) => q.id),
    id,
  );
  const stored =
    snapshot.version === 1
      ? []
      : await services.db
          .select({ id: revisions.entityId, snapshot: revisions.snapshot })
          .from(revisions)
          .where(
            and(
              eq(revisions.entityType, "question"),
              sql`(${revisions.entityId},${revisions.revision}) in (select * from unnest(${sql.param(wanted.map((q) => q.id))}::uuid[],${sql.param(wanted.map((q) => q.revision))}::int[]))`,
            ),
          );
  const versions = new Map(
    stored.map((row) => [row.id, questionSnapshotSchema.safeParse(row.snapshot).data]),
  );
  for (const ref of wanted) {
    const row = today.visible.get(ref.id)?.row;
    const past = "query" in ref ? ref : versions.get(ref.id);
    if (!row || row.dashboardId !== id) {
      const message = today.unavailable.get(ref.id);
      if (restore) throw message ? unavailable() : unseen("question");
      hidden.set(ref.id, message);
    } else if (!past || ("dashboardId" in past && past.dashboardId !== id)) {
      if (restore) throw unavailable();
      hidden.set(ref.id, "This version cannot be shown.");
    } else if (!canSeeData(await queryAccess(services, checker, past.query))) {
      if (restore) throw unseen("question");
      hidden.set(ref.id, undefined);
    } else {
      const { name, description, query, visualization } = past;
      documents.push({
        id: ref.id,
        revision: restore ? row.revision : ref.revision,
        name,
        description,
        query,
        visualization,
      });
    }
  }
  return { documents, hidden };
}

/** The selected revision, never falling back to today's document for an unavailable question. */
export async function readVersion(
  services: Services,
  checker: AccessChecker,
  target: HistoryTarget,
  version: number,
): Promise<PastVersion> {
  const { facts, place } = await current(services, checker, target);
  const { row, snapshot } = await one(services, checker, target, version);
  const base = { ...stamp(row), canRestore: actionsOf(facts).edit };
  const { name, description } = snapshot;
  if ("query" in snapshot) {
    const { query, visualization, resultColumns } = snapshot;
    return {
      ...base,
      kind: "question",
      question: {
        name,
        description,
        query,
        visualization,
        resultColumns: await columnsFor(services, checker, { query, resultColumns }),
      },
      sentence: query.type === "native" ? null : await sentence(services, checker, snapshot),
    };
  }
  if (!place) throw unseen("dashboard");
  const { documents, hidden } = await ownQuestions(services, checker, target.id, snapshot, false);
  const shown = await draftCards(
    services,
    checker,
    { id: target.id, place },
    snapshot.cards,
    documents,
  );
  const cards = shown.map((card) => {
    if (card.kind !== "question") return card;
    if (hidden.has(card.questionId)) {
      const message = hidden.get(card.questionId);
      return {
        ...card,
        question: { available: false as const, ...(message ? { message } : {}) },
        overrides: {},
        wiring: [],
      };
    }
    return card.question.available
      ? { ...card, question: { ...card.question, canEdit: false } }
      : card;
  });
  return {
    ...base,
    kind: "dashboard",
    dashboard: {
      name,
      description,
      tabs: snapshot.tabs,
      parameters: snapshot.parameters,
      cards,
      questions: documents,
    },
  };
}

async function restoring(
  services: Services,
  checker: AccessChecker,
  target: HistoryTarget,
  input: RestoreVersion,
) {
  const { facts, revision } = await current(services, checker, target);
  requireAction(facts, "edit");
  if (input.revision !== revision)
    throw new NoviError(
      "conflict",
      `Someone changed this ${target.kind}. Check its history before restoring.`,
    );
  const { row, snapshot } = await one(services, checker, target, input.version);
  const within: WithinChange = async (tx, changed) => {
    await tx
      .update(revisions)
      .set({ restoredFrom: row.at })
      .where(and(belongs(target), eq(revisions.revision, changed.revision)));
  };
  return { snapshot, within };
}

function invalid(message?: string) {
  return new NoviError(
    "invalid-request",
    `This version cannot be saved. ${message ?? "Check its names and settings."}`,
  );
}

/** Restoring passes the same input schema and save as a complete edit, including query authorization. */
export async function restoreQuestionVersion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: RestoreVersion,
) {
  const { snapshot, within } = await restoring(services, checker, { kind: "question", id }, input);
  if (!("query" in snapshot)) throw unavailable();
  const { name, description, query, visualization } = snapshot;
  const parsed = questionRoutes.update.body?.safeParse({
    revision: input.revision,
    name,
    description,
    query,
    visualization,
  });
  if (!parsed?.success) throw invalid(parsed?.error.issues[0]?.message);
  return updateQuestion(services, checker, actor, id, parsed.data, { within, restoring: true });
}

/** Removed questions return through the dashboard's own save. Ownership never transfers. */
export async function restoreDashboardVersion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: RestoreVersion,
) {
  const { snapshot, within } = await restoring(services, checker, { kind: "dashboard", id }, input);
  if (!("cards" in snapshot)) throw unavailable();
  const { documents } = await ownQuestions(services, checker, id, snapshot, true);
  const { name, description, tabs, cards, parameters } = snapshot;
  // A normal save receives no overrides or wires for an out-of-sight question.
  // In particular, a name error must not describe a hidden override.
  const owned = new Set(documents.map((q) => q.id));
  const external = cards.flatMap((card) =>
    card.kind === "question" && !owned.has(card.questionId) && (card.overrides || card.wiring)
      ? [card.questionId]
      : [],
  );
  const { visible } = await cardQuestions(services, checker, external);
  const parsed = dashboardDocumentSchema.safeParse({
    revision: input.revision,
    name,
    description,
    parameters,
    tabs,
    cards: cards.map((card) => {
      if (card.kind !== "question" || owned.has(card.questionId) || visible.has(card.questionId))
        return card;
      const { overrides: _overrides, wiring: _wiring, ...layout } = card;
      return layout;
    }),
    questions: documents,
  });
  if (!parsed.success) throw invalid(parsed.error.issues[0]?.message);
  return saveDashboard(services, checker, actor, id, parsed.data, { within, restoring: true });
}
