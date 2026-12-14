import {
  type CardInput,
  type HistoryTarget,
  isNoviError,
  NoviError,
  neededTags,
  type Publication,
  type PublicPreview,
  publicationSchema,
  tagParameter,
} from "@novi/core";
import {
  compareVersions,
  type HistoryNames,
  resolvedSentence,
  sameExpr,
  templateTags,
} from "@novi/query";
import { accessFor } from "../access/checker.ts";
import { publishable } from "../access/public-links.ts";
import { authorizeWire } from "../access/query-access.ts";
import type { QuestionRow } from "../content/items.ts";
import { authorizeQueryChange } from "../content/questions.ts";
import { dashboardSnapshot, questionSnapshot } from "../content/revisions.ts";
import { queryLanguage } from "../engines.ts";
import type { UserSubject } from "../identity/subject.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { graphTable, type SourceGraph } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";

/** Compare questions once each, including those reached only through another question. */
export function reviewQueries(before: Publication | undefined, after: Publication) {
  const prior = new Map(before?.questions.map((q) => [q.id, q]));
  const current = new Map(after.questions.map((q) => [q.id, q]));
  const sentences = new Map(
    [...prior.values(), ...current.values()].map((q) => [q.snapshot, q.sentence]),
  );
  const names: HistoryNames = {
    collection: () => undefined,
    sentence: (q) => sentences.get(q) ?? null,
    question: (card, board) =>
      card.overrides?.title ??
      (board === before?.dashboard ? prior : current).get(card.questionId)?.snapshot.name,
  };
  const changes =
    before?.dashboard && after.dashboard
      ? compareVersions(before.dashboard, after.dashboard, names).changes
      : [];
  const queries: PublicPreview["queries"] = [];
  const text = (q: Publication["questions"][number]) =>
    q.snapshot.query.type === "native" ? q.snapshot.query.text : q.sentence;
  for (const q of after.questions) {
    const old = prior.get(q.id);
    const difference = old && compareVersions(old.snapshot, q.snapshot, names);
    for (const word of difference?.changes ?? [])
      changes.push(
        after.dashboard || q.id !== after.target.id ? `“${q.snapshot.name}” · ${word}` : word,
      );
    if (old && sameExpr(old.snapshot.query, q.snapshot.query)) continue;
    // History omits identical wording. Two distinct queries can read alike.
    const next = text(q);
    if (next === null)
      throw new NoviError("unsupported", "This query cannot be shown for publication.");
    queries.push({
      id: q.id,
      name: q.snapshot.name,
      ...(difference?.query ?? {
        before: old ? text(old) : null,
        after: next,
        native: q.snapshot.query.type === "native" || old?.snapshot.query.type === "native",
      }),
    });
  }
  return { changes, queries };
}

/** A refused query or copy can be left out. Operational failures must surface. */
export function cannotPublish(error: unknown) {
  return (
    isNoviError(error) &&
    [
      "not-found",
      "forbidden",
      "invalid-request",
      "invalid-query",
      "conflict",
      "unsupported",
    ].includes(error.code)
  );
}

/** Build and authorize the exact same document for a preview and for its confirmation. */
export async function publication(services: Services, subject: UserSubject, target: HistoryTarget) {
  const { name, revision } = await publishable(services.db, subject, target);
  const checker = accessFor(services, subject);
  const scope = scopeFor(services, checker);
  const board =
    target.kind === "dashboard" ? await dashboardSnapshot(services.db, target.id) : null;
  if (board?.version === 1)
    throw new NoviError("unsupported", "Update Novi to publish this dashboard.");
  const questions = new Map<string, Publication["questions"][number]>();
  const tables = new Map<string, Publication["tables"][number]>();
  const nativeSources = new Map<string, Publication["nativeSources"][number]>();
  const omitted: string[] = [];
  const cards: CardInput[] = [];
  const remember = (q: QuestionRow, resolved: SourceGraph["root"]["resolved"]) => {
    if (!questions.has(q.id))
      questions.set(q.id, {
        id: q.id,
        revision: q.revision,
        snapshot: questionSnapshot(q),
        sentence: resolved ? resolvedSentence(resolved) : null,
      });
  };
  const inspect = (graph: SourceGraph) => {
    for (const { row, resolved } of graph.questions.values()) remember(row, resolved);
    for (const node of [graph.root, ...graph.questions.values()]) {
      for (const ref of node.reads.tables) {
        const table = graphTable(graph, ref);
        if (table)
          tables.set(table.id, {
            id: table.id,
            datasourceId: table.datasourceId,
            name: [graph.sources.get(table.datasourceId)?.name, table.schema, table.name]
              .filter(Boolean)
              .join(" · "),
          });
      }
      const query = "query" in node ? node.query : node.row.query;
      if (query.type === "native") {
        const source = graph.sources.get(query.datasourceId);
        if (!source) throw new NoviError("invalid-query", "The data source is missing.");
        nativeSources.set(source.id, { id: source.id, name: source.name });
        for (const tag of query.tags) {
          const table = tag.field && source.metadata.get(tag.field);
          if (table)
            tables.set(table.id, {
              id: table.id,
              datasourceId: table.datasourceId,
              name: [source.name, table.schema, table.name].filter(Boolean).join(" · "),
            });
        }
      }
    }
  };
  const authorized = new Map<string, SourceGraph>();
  const include = async (id: string, card?: Extract<CardInput, { kind: "question" }>) => {
    let label =
      card && board ? card.overrides?.title || `Card ${board.cards.indexOf(card) + 1}` : name;
    try {
      const stored = await scope.stored(id);
      if (!stored || !(await scope.canViewQuestion(stored.row)))
        throw new NoviError("not-found", "This question is unavailable.");
      const q = stored.row;
      label = card?.overrides?.title || q.name;
      if (stored.trashed)
        throw new NoviError("conflict", "Restore this question before sharing it.");
      const graph =
        authorized.get(id) ?? (await authorizeQueryChange(services, checker, q.query, q.id)).graph;
      authorized.set(id, graph);
      const wires: SourceGraph[] = [];
      for (const wire of card?.wiring ?? []) {
        const parameter = board?.parameters.find((p) => p.id === wire.parameterId);
        if (!parameter) throw new NoviError("invalid-query", "This filter is unavailable.");
        wires.push(await authorizeWire(services, checker, q.query, parameter, wire.target));
      }
      remember(q, graph.root.resolved);
      inspect(graph);
      for (const wired of wires) inspect(wired);
      if (card) cards.push(card);
    } catch (error) {
      if (!card || !cannotPublish(error)) throw error;
      omitted.push(label);
    }
  };
  if (board) {
    for (const card of board.cards) {
      if (card.kind === "question") await include(card.questionId, card);
      else cards.push(card);
    }
  } else await include(target.id);
  const questionParameters: Publication["questionParameters"] = [];
  const standalone = authorized.get(target.id);
  if (!board && standalone?.root.query.type === "native") {
    const query = standalone.root.query;
    const source = standalone.sources.get(query.datasourceId);
    const engine = source && services.engines.get(source.engine);
    const language = engine && queryLanguage(engine, query.language);
    if (!language) throw new NoviError("unsupported", "This question's language isn't available.");
    const needed = neededTags(query.tags, templateTags(query.text, language.syntax).uses);
    for (const tag of query.tags) {
      const parameter = tagParameter(tag, needed.has(tag.name));
      if (tag.kind === "field-filter" && tag.field) parameter.values = { source: "targets" };
      questionParameters.push(parameter);
    }
  }
  const copy = publicationSchema.parse({
    questionParameters,
    omitted,
    version: 1,
    target: { kind: target.kind, id: target.id },
    revision,
    dashboard: board
      ? { ...board, cards, questions: board.questions.filter((q) => questions.has(q.id)) }
      : null,
    questions: [...questions.values()],
    tables: [...tables.values()],
    nativeSources: [...nativeSources.values()],
  });
  const bytes = JSON.stringify(copy);
  if (Buffer.byteLength(bytes) > 8 * 1024 * 1024)
    throw new NoviError(
      "invalid-request",
      "This copy is too large to share. Try a dashboard with fewer questions.",
    );
  const preview = {
    target: copy.target,
    name,
    revision,
    cards: board ? cards.length : 1,
    omitted,
    tables: [
      ...copy.tables.map((t) => t.name),
      ...copy.nativeSources.map((s) => `${s.name} · SQL (may read any table)`),
    ],
    seal: services.secrets.digest("publication", JSON.stringify([subject.userId, bytes])),
  };
  return { copy, preview };
}
