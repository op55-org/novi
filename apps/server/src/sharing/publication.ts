import {
  type CardInput,
  type HistoryTarget,
  isNoviError,
  NoviError,
  neededTags,
  type Parameter,
  type ParameterTarget,
  type Publication,
  type PublicLink,
  type PublicPreview,
  publicationSchema,
  type QueryColumn,
  tagParameter,
} from "@novi/core";
import {
  choiceLabels,
  columnHint,
  compareVersions,
  fieldPath,
  filterDestination,
  generatedName,
  type HistoryNames,
  hasValue,
  linkDestinations,
  listsTargets,
  outputColumns,
  outsideList,
  queryWords,
  sameExpr,
  templateTags,
  visitorMayAsk,
} from "@novi/query";
import { accessFor } from "../access/checker.ts";
import { publishable } from "../access/public-links.ts";
import { authorizeWire } from "../access/query-access.ts";
import type { QuestionRow } from "../content/items.ts";
import { querySentence } from "../content/query-sentence.ts";
import { authorizeQueryChange } from "../content/questions.ts";
import { dashboardSnapshot, questionSnapshot } from "../content/revisions.ts";
import type { StoredColumns } from "../db/result-columns.ts";
import { queryLanguage } from "../engines.ts";
import type { UserSubject } from "../identity/subject.ts";
import { availableColumns } from "../pipeline/native-names.ts";
import { targetKey } from "../pipeline/parameters.ts";
import { digestOf } from "../pipeline/readings.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { graphTable, type SourceGraph } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";
import { publishedFields } from "./fields.ts";
import { type NativeOutputs, requestOutputs } from "./outputs.ts";
import { publishedLayout } from "./visit.ts";

type Candidate = Extract<Publication, { version: 2 }>;
type Document =
  | Omit<Candidate, "contentHash">
  | Omit<Extract<Publication, { version: 1 }>, "contentHash">;

/**
 * The same choices determine whether Share offers a replacement and whether
 * confirmation still matches the review. The order of discovering questions
 * and sources is incidental. Card layout, filter order and tab order are not.
 */
export function publicationChoices(document: Document) {
  const { target, dashboard, questions, omitted, tables, nativeSources } = document;
  return {
    target,
    ...(document.version === 2 ? { outputs: document.outputs } : {}),
    dashboard: dashboard && {
      name: dashboard.name,
      description: dashboard.description,
      cards: dashboard.cards,
      parameters: dashboard.parameters,
      tabs: dashboard.tabs,
    },
    questions: questions
      .map(({ id, snapshot: { name, description, query, visualization } }) => ({
        id,
        name,
        description,
        query,
        visualization,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    omitted,
    tables,
    nativeSources,
  };
}

type ChoiceField = { path: string; source: string };
type ChoiceFields = Map<string, ChoiceField & { card: string }>;
type WireReview = { label: string; fields: Map<string, ChoiceField> };

const wireKey = (cardId: string, parameterId: string, target: ParameterTarget) =>
  JSON.stringify([cardId, parameterId, targetKey(target)]);

// Different sources may themselves have the same name.
function choiceNames(fields: ChoiceFields) {
  const items = [...fields.values()];
  const paths = new Map<string, number>();
  for (const { path } of items) paths.set(path, (paths.get(path) ?? 0) + 1);
  const labels = items.map(({ path, source }) =>
    paths.get(path) === 1 ? path : `${source} · ${path}`,
  );
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return labels.map((label, i) => (repeated.has(label) ? `${label} · ${items[i]?.card}` : label));
}

// Approval and comparisons use the actual output names. A builder
// can inherit machine keys from SQL, which have no place in the review.
function reviewLabels(snapshot: Publication["questions"][number]["snapshot"], outputs: string[]) {
  if (snapshot.query.type === "native" || !outputs.some(generatedName)) return outputs;
  const labels = choiceLabels(snapshot.resultColumns);
  return outputs.map((name) =>
    generatedName(name) ? (labels.get(name) ?? columnHint(name) ?? "Missing column") : name,
  );
}

/** Compare questions once each, including those reached only through another question. */
export function reviewQueries(
  before: Publication | undefined,
  after: Publication,
  choices: ReadonlyMap<string, WireReview> = new Map(),
) {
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
  const layout = publishedLayout({ copy: after, publicationId: after.target.id });
  const titles = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const card of layout.cards) {
    if (card.kind !== "question") continue;
    const title = card.overrides?.title ?? current.get(card.questionId)?.snapshot.name ?? "";
    titles.set(card.id, title);
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  for (const [i, card] of layout.cards.entries()) {
    const title = titles.get(card.id);
    if (title !== undefined && counts.get(title) !== 1)
      titles.set(card.id, `${title} (card ${i + 1})`);
  }
  const controls = layout.parameters.map((parameter) => ({
    parameter,
    cards: [] as string[],
    fields: new Map<string, ChoiceField & { card: string }>(),
  }));
  const byId = new Map(controls.map((control) => [control.parameter.id, control]));
  for (const card of layout.cards) {
    if (card.kind !== "question") continue;
    const title = titles.get(card.id) ?? "";
    for (const { parameterId, target } of card.wiring ?? []) {
      const control = byId.get(parameterId);
      if (!control) continue;
      const info = choices.get(wireKey(card.id, parameterId, target));
      control.cards.push(`${title} · ${info?.label ?? filterDestination(target).label}`);
      for (const [id, field] of info?.fields ?? []) {
        if (!control.fields.has(id)) control.fields.set(id, { ...field, card: title });
      }
    }
  }
  const contents: PublicPreview["contents"] = {
    controls: controls.map(({ parameter, cards, fields }) => ({
      parameter,
      cards,
      fields: choiceNames(fields),
    })),
    cards:
      after.dashboard?.cards.map((card) => {
        if (card.kind === "question")
          return {
            title: titles.get(card.id) ?? "",
            questionId: card.questionId,
          };
        if (card.kind === "link")
          return { title: card.title ? `${card.title} · ${card.url}` : card.url };
        return { title: card.text };
      }) ?? [],
    questions: after.questions.map(({ id, snapshot }) => {
      const text = queryWords(snapshot, names);
      if (text === null)
        throw new NoviError("unsupported", "This query cannot be shown for publication.");
      return {
        id,
        name: snapshot.name,
        text,
        native: snapshot.query.type === "native",
        outputs: after.version === 2 ? reviewLabels(snapshot, after.outputs[id] ?? []) : [],
      };
    }),
  };
  if (before?.version === after.version && before.contentHash === after.contentHash)
    return { changes: [], queries: [], contents };
  const changes =
    before?.dashboard && after.dashboard
      ? compareVersions(
          before.dashboard,
          // Placement is private. Owned questions are compared below by content.
          {
            ...after.dashboard,
            collectionId: before.dashboard.collectionId,
            questions: before.dashboard.questions,
          },
          names,
        ).changes
      : linkDestinations(after.dashboard?.cards ?? []);
  if (before && !sameExpr(before.omitted, after.omitted))
    changes.push("Changed which cards are left out");
  if (
    before &&
    (!sameExpr(before.tables, after.tables) || !sameExpr(before.nativeSources, after.nativeSources))
  )
    changes.push("Changed the tables or SQL data sources read by the link");
  const queries: PublicPreview["queries"] = [];
  const text = (q: Publication["questions"][number]) => queryWords(q.snapshot, names);
  for (const q of after.questions) {
    const old = prior.get(q.id);
    if (after.version === 2) {
      const outputs = after.outputs[q.id] ?? [];
      const previous = before?.version === 2 ? before.outputs[q.id] : undefined;
      const now = new Set(outputs);
      const then = new Set(previous);
      const added = [...now].filter((name) => !then.has(name));
      const removed = [...then].filter((name) => !now.has(name));
      const title = q.snapshot.name;
      // Output lists are sorted. A repeated name can close a card even
      // when the set of names seen by the administrator is unchanged.
      if (now.size !== outputs.length) {
        const repeated = new Set(
          outputs.filter((name, index) => index > 0 && outputs[index - 1] === name),
        );
        changes.push(
          `“${title}” cannot answer because its SQL repeats ${[...repeated].join(", ")}`,
        );
      } else if (previous && previous.length !== then.size) {
        changes.push(`“${title}” returns distinct column names`);
      }
      if (!outputs.length) changes.push(`“${title}” cannot show any columns`);
      else if (!previous)
        changes.push(`Shows ${title} · ${reviewLabels(q.snapshot, outputs).join(", ")}`);
      else if (added.length)
        changes.push(
          `Shows ${added.length === 1 ? "a column" : "columns"} added to ${title} · ${reviewLabels(q.snapshot, added).join(", ")}`,
        );
      if (removed.length)
        changes.push(
          `Stops showing columns of ${title} · ${reviewLabels(old?.snapshot ?? q.snapshot, removed).join(", ")}`,
        );
    }
    const difference = old && compareVersions(old.snapshot, q.snapshot, names);
    for (const word of difference?.changes ?? [])
      changes.push(
        after.dashboard || q.id !== after.target.id ? `“${q.snapshot.name}” · ${word}` : word,
      );
    if (old && sameExpr(old.snapshot.query, q.snapshot.query)) continue;
    // History names changes with identical wording. Show that query once.
    const next = text(q);
    if (next === null)
      throw new NoviError("unsupported", "This query cannot be shown for publication.");
    queries.push({
      id: q.id,
      name: q.snapshot.name,
      ...(difference?.query ?? {
        before: null,
        after: next,
        native: q.snapshot.query.type === "native" || old?.snapshot.query.type === "native",
      }),
    });
  }
  return { changes, queries, contents };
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
export async function publication(
  services: Services,
  subject: UserSubject,
  target: HistoryTarget,
  link?: Pick<PublicLink, "id" | "revision">,
  native?: NativeOutputs | "list",
  reviewValues?: PublicPreview["reviewValues"],
) {
  const { name, revision } = await publishable(services.db, subject, target);
  const checker = accessFor(services, subject);
  const scope = scopeFor(services, checker);
  const settings = await scope.settings();
  const board =
    target.kind === "dashboard" ? await dashboardSnapshot(services.db, target.id) : null;
  if (board?.version === 1)
    throw new NoviError("unsupported", "Update Novi to publish this dashboard.");
  const questionParameters: Publication["questionParameters"] = [];
  const required = new Map<string, Publication["questionParameters"]>();
  const remembered: Candidate["remembered"] = {};
  const reviewKeys = new Map<string, StoredColumns>();
  const inputs: Candidate["inputs"] = {};
  const outputs: Candidate["outputs"] = {};
  const questions = new Map<string, Publication["questions"][number]>();
  const tables = new Map<string, { datasourceId: string; name: string }>();
  const nativeSources = new Map<string, string>();
  const omitted: string[] = [];
  const cards: CardInput[] = [];
  const choices = new Map<string, WireReview>();
  // Use only the graphs of included cards. A later wire can still cause
  // the whole card to be omitted.
  function recordWire(
    parameter: Parameter,
    target: ParameterTarget,
    graph: SourceGraph,
    cardId: string,
    questionId: string,
  ) {
    if (native === "list") return;
    const { label, direct } = filterDestination(target, graph.root.resolved);
    const names = new Map<string, ChoiceField>();
    choices.set(wireKey(cardId, parameter.id, target), { label, fields: names });
    if (!listsTargets(parameter)) return;
    const role = direct ? null : [questionId, targetKey(target)];
    for (const { fields } of publishedFields(graph, { target })) {
      for (const field of fields) {
        if (field.role !== "value") continue;
        const { datasourceId, schema, table, column } = field;
        names.set(JSON.stringify([datasourceId, schema, table, column, role]), {
          path: direct ? fieldPath(field) : `${fieldPath(field)} · ${label}`,
          source: graph.sources.get(datasourceId)?.name ?? "",
        });
      }
      if (!names.size && target.type === "column") {
        // A constant, a count or a saved SQL output can supply choices
        // without a known field whose values the list can show.
        const id = graph.root.query.datasourceId;
        names.set(JSON.stringify([id, role]), {
          path: label,
          source: graph.sources.get(id)?.name ?? "",
        });
      }
    }
  }
  const remember = (
    q: QuestionRow,
    graph: SourceGraph,
    resolved: SourceGraph["root"]["resolved"],
  ) => {
    if (questions.has(q.id)) return;
    const columns: QueryColumn[] = resolved ? outputColumns(resolved) : availableColumns(q);
    if (q.query.type === "native" && native !== "list") {
      reviewKeys.set(q.id, q.resultColumns);
      const query = q.query;
      const source = graph.sources.get(query.datasourceId);
      const engine = source && services.engines.get(source.engine);
      const language = engine && queryLanguage(engine, query.language);
      if (!language)
        throw new NoviError("unsupported", "This question's language isn't available.");
      const needed = neededTags(query.tags, templateTags(query.text, language.syntax).uses);
      const parameters = query.tags.map((tag) => {
        const parameter = tagParameter(tag, needed.has(tag.name));
        if (!board && q.id === target.id) {
          if (tag.kind === "field-filter" && tag.field) parameter.values = { source: "targets" };
          questionParameters.push(parameter);
          recordWire(parameter, { type: "tag", name: parameter.id }, graph, q.id, q.id);
        }
        return parameter;
      });
      const missing = parameters.filter((p) => p.required && !hasValue(p.default));
      if (missing.length) required.set(q.id, missing);
    }
    outputs[q.id] = columns.map((c) => c.reportedName ?? c.name).sort();
    questions.set(q.id, {
      id: q.id,
      revision: q.revision,
      // PublishedScope needs the remembered columns for questions built on SQL.
      // The saved question's placement is checked live and never published.
      snapshot: { ...questionSnapshot(q), collectionId: null, dashboardId: null },
      sentence: querySentence(services, graph, q.query, resolved, settings),
    });
  };
  const inspect = (graph: SourceGraph) => {
    for (const { row, resolved } of graph.questions.values()) remember(row, graph, resolved);
    for (const node of [graph.root, ...graph.questions.values()]) {
      for (const ref of node.reads.tables) {
        const table = graphTable(graph, ref);
        if (table) {
          inputs[table.id] ??= table.relation.columns.map((c) => ({
            name: c.name,
            visible: c.visibility === "visible",
          }));
          tables.set(table.id, {
            datasourceId: table.datasourceId,
            name: [graph.sources.get(table.datasourceId)?.name, table.schema, table.name]
              .filter(Boolean)
              .join(" · "),
          });
        }
      }
      const query = "query" in node ? node.query : node.row.query;
      if (query.type === "native") {
        const source = graph.sources.get(query.datasourceId);
        if (!source) throw new NoviError("invalid-query", "The data source is missing.");
        nativeSources.set(source.id, source.name);
        for (const tag of query.tags) {
          const table = tag.field && source.metadata.get(tag.field);
          if (table) {
            inputs[table.id] ??= table.relation.columns.map((c) => ({
              name: c.name,
              visible: c.visibility === "visible",
            }));
            tables.set(table.id, {
              datasourceId: table.datasourceId,
              name: [source.name, table.schema, table.name].filter(Boolean).join(" · "),
            });
          }
        }
      }
    }
  };
  // The graph is resolved a second time with the observed SQL names. Never
  // carry an observation to another statement or another revision of its tags.
  if (native && native !== "list")
    for (const [id, observed] of native) {
      const stored = await scope.stored(id);
      if (stored && sameExpr(stored.row.query, observed.query)) {
        remembered[id] = digestOf(stored.row.resultColumns);
        stored.row.resultColumns = observed.columns;
      }
    }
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
      const wires: { parameter: Parameter; target: ParameterTarget; graph: SourceGraph }[] = [];
      for (const wire of card?.wiring ?? []) {
        const parameter = board?.parameters.find((p) => p.id === wire.parameterId);
        if (!parameter) throw new NoviError("invalid-query", "This filter is unavailable.");
        wires.push({
          parameter,
          target: wire.target,
          graph: await authorizeWire(services, checker, q.query, parameter, wire.target),
        });
      }
      remember(q, graph, graph.root.resolved);
      inspect(graph);
      for (const wire of wires) {
        inspect(wire.graph);
        recordWire(wire.parameter, wire.target, wire.graph, card?.id ?? id, id);
      }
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
  if (native !== "list") {
    for (const [id, parameters] of required) {
      const direct = cards.filter((c) => c.kind === "question" && c.questionId === id);
      if (
        id !== target.id &&
        (!direct.length ||
          direct.some(
            (c) =>
              c.kind === "question" &&
              parameters.some(
                (p) => !c.wiring?.some((w) => w.target.type === "tag" && w.target.name === p.id),
              ),
          ))
      )
        throw new NoviError(
          "invalid-query",
          "Give each required SQL variable a default or connect it to a dashboard filter before publishing.",
        );
    }
    requestOutputs(questions, required, reviewValues, reviewKeys, native);
  }
  const document = {
    questionParameters,
    omitted,
    version: 2,
    inputs,
    outputs,
    remembered,
    target: { kind: target.kind, id: target.id },
    revision,
    dashboard: board
      ? { ...board, cards, questions: board.questions.filter((q) => questions.has(q.id)) }
      : null,
    questions: [...questions.values()],
    tables: [...tables]
      .map(([id, { datasourceId }]) => ({ id, datasourceId }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    nativeSources: [...nativeSources.keys()].sort(),
  } satisfies Omit<Candidate, "contentHash">;
  const copy = publicationSchema.parse({
    ...document,
    contentHash: digestOf(publicationChoices(document)),
  });
  // A visit starts from every default. One its comparison cannot use closes the page as it opens,
  // and one its list lacks could never be chosen again.
  const { parameters } = publishedLayout({ copy, publicationId: target.id });
  const refused = parameters.find(
    (p) => p.default !== undefined && (!visitorMayAsk(p, p.default) || outsideList(p, p.default)),
  );
  if (refused)
    throw new NoviError(
      "invalid-request",
      `${board ? "The filter" : "The variable"} “${refused.name}” starts with a value it cannot take. Choose another default or clear it, save, then share again.`,
    );
  const bytes = JSON.stringify(copy);
  if (Buffer.byteLength(bytes) > 8 * 1024 * 1024)
    throw new NoviError(
      "invalid-request",
      "This copy is too large to share. Try a dashboard with fewer questions.",
    );
  const preview = {
    reviewValues,
    target: copy.target,
    name,
    revision,
    cards: board ? cards.length : 1,
    omitted,
    tables: [
      ...[...tables.values()].map((t) => t.name),
      ...[...nativeSources.values()].map((name) => `${name} · SQL (may read any table)`),
    ],
    seal: services.secrets.digest(
      "publication",
      JSON.stringify([
        subject.userId,
        copy.contentHash,
        link?.id,
        link?.revision,
        digestOf(reviewValues ?? {}),
      ]),
    ),
  };
  return { copy, preview, choices };
}
