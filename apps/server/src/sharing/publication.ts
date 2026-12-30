import {
  asItLooks,
  type CardInput,
  type DashboardSnapshot,
  type HistoryTarget,
  isNoviError,
  NoviError,
  neededTags,
  type Parameter,
  type ParameterTarget,
  type ParameterValue,
  type ParameterValues,
  type Publication,
  type PublicLink,
  type PublicPreview,
  parameterOperator,
  publicationSchema,
  type QueryColumn,
  tagParameter,
} from "@novi/core";
import {
  applyParameters,
  asksForBins,
  choiceLabels,
  columnHint,
  columnWords,
  compareVersions,
  fieldPath,
  filterDestination,
  type HistoryNames,
  hasValue,
  type InputField,
  listsRows,
  listsTargets,
  outputColumns,
  outsideList,
  type ParameterWiring,
  queryWords,
  sameExpr,
  templateTags,
  visitorMayAsk,
} from "@novi/query";
import { accessFor } from "../access/checker.ts";
import { publishable } from "../access/public-links.ts";
import { authorizeWire } from "../access/query-access.ts";
import { type Published, seenByEveryone } from "../access/readers.ts";
import type { QuestionRow } from "../content/items.ts";
import { querySentence } from "../content/query-sentence.ts";
import { authorizeQueryChange } from "../content/questions.ts";
import { dashboardSnapshot, questionSnapshot } from "../content/revisions.ts";
import { plainForm, type StoredColumns } from "../db/result-columns.ts";
import { queryLanguage } from "../engines.ts";
import type { UserSubject } from "../identity/subject.ts";
import { sourceOptions } from "../pipeline/combine.ts";
import { availableColumns } from "../pipeline/native-names.ts";
import { targetKey } from "../pipeline/parameters.ts";
import { digestOf } from "../pipeline/readings.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { graphTable, resolveSources, type SourceGraph } from "../pipeline/sources.ts";
import { givingWay } from "../services/give-way.ts";
import type { Services } from "../services.ts";
import { publishedFields } from "./fields.ts";
import { type NativeOutputs, requestOutputs } from "./outputs.ts";
import { ReviewedScope } from "./scope.ts";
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
type CardName = PublicPreview["care"]["rows"][number];
type ChoiceFields = Map<string, ChoiceField & { card: CardName }>;
type WireReview = { label: string; fields: Map<string, ChoiceField>; needsValue: boolean };

/** What a review says beyond the copy itself, gathered while the copy is made. */
export interface ReviewContext {
  /** What each wire filters and lists, and whether its card runs without a value, by its `wireKey`. */
  wires: ReadonlyMap<string, WireReview>;
  /** Each card's place on the publisher's dashboard, which also holds the cards left out. */
  places: ReadonlyMap<string, number> | null;
  /** The titles of the cards left out and why each is, by card. */
  omitted: ReadonlyMap<string, { title: string; why: string }>;
  /** The columns each question returns, by the words a person knows them by. */
  labels: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /**
   * All that each card included reads, its filters' choices too, and where its question is, by
   * card; a question alone is by its id. One of the dashboard's own is where the dashboard is,
   * which `board` says for all of them.
   */
  reads: ReadonlyMap<string, Published>;
  /** The dashboard itself. */
  board: Published | null;
}

/** What of a publication not everyone who uses Novi can see all of. */
export interface Restricted {
  /** Whether not everyone can open the dashboard. */
  board: boolean;
  /** The cards included, by id, whose question or data not everyone can see all of. */
  cards: ReadonlySet<string>;
}

/** Judges a dashboard and its cards against who may open them and see their data in Novi. */
export async function restrictedParts(
  services: Services,
  subject: UserSubject,
  { reads, board }: Pick<ReviewContext, "reads" | "board">,
): Promise<Restricted> {
  const [shown = true, ...open] = await seenByEveryone(services, accessFor(services, subject), [
    board ?? { graphs: [] },
    ...reads.values(),
  ]);
  return { board: !shown, cards: new Set([...reads.keys()].filter((_, i) => !open[i])) };
}

/** Whether the question a graph is of lists single rows. */
const listsSingleRows = ({ root, questions }: SourceGraph) =>
  root.resolved !== null && listsRows(root.resolved, (id) => questions.get(id)?.resolved);

/** Where each card stands, counted from 1, one tab after another. */
function cardPlaces({ cards, tabs }: Pick<DashboardSnapshot, "cards" | "tabs">) {
  const order = new Map(tabs.map(({ id }, i) => [id, i]));
  const tab = (card: CardInput) => order.get(card.tabId ?? "") ?? 0;
  // A snapshot holds its cards by row, then by column, whatever their tab.
  return new Map([...cards].sort((a, b) => tab(a) - tab(b)).map((card, i) => [card.id, i + 1]));
}

/** A card's title, and after it what a filter lands on. */
const cardWords = (title: string, land?: string) => [title, land].filter(Boolean).join(" · ");

/**
 * What tells each card of a dashboard apart in a review, by card: its title and, where that is
 * not enough, its place. It is not enough for a card without a title, for two that share one, and
 * for a card whose words, with what a filter lands on after them, are or begin like another's
 * ("Stock" on "Step 1 · Region" and "Stock · Step 1" on "Region"). A card has one answer for the
 * whole review, so the card a filter names is found again beside its query. Words are compared as
 * they look (`asItLooks`): a joiner at the end of a title tells a reader nothing.
 */
export function cardNames(
  cards: readonly {
    id: string;
    title: string;
    place: number;
    lands?: readonly string[] | undefined;
  }[],
): ReadonlyMap<string, CardName> {
  const titles = new Map<string, number>();
  for (const { title } of cards) {
    const look = asItLooks(title);
    titles.set(look, (titles.get(look) ?? 0) + 1);
  }
  return new Map(
    cards.map(({ id, title, place, lands = [] }) => {
      const own = asItLooks(title);
      const words = lands.map((land) => asItLooks(cardWords(title, land)));
      const ambiguous =
        own === "" ||
        titles.get(own) !== 1 ||
        [...titles.keys()].some(
          (other) =>
            other !== own && words.some((each) => each === other || each.startsWith(`${other} · `)),
        );
      return [id, { text: title, ...(ambiguous ? { place } : {}) }];
    }),
  );
}

const wireKey = (cardId: string, parameterId: string, target: ParameterTarget) =>
  JSON.stringify([cardId, parameterId, targetKey(target)]);

/** Whether another of `words` looks like the one asked about. */
function repeats(words: readonly string[]) {
  const seen = new Set<string>();
  const again = new Set<string>();
  for (const look of words.map(asItLooks)) (seen.has(look) ? again : seen).add(look);
  return (word: string) => again.has(asItLooks(word));
}

// Different sources may themselves have the same name.
function choiceNames(fields: ChoiceFields) {
  const items = [...fields.values()];
  const samePath = repeats(items.map(({ path }) => path));
  const labels = items.map(({ path, source }) => (samePath(path) ? `${source} · ${path}` : path));
  const sameLabel = repeats(labels);
  return items.map(({ card }, i) => {
    const text = labels[i] ?? "";
    return sameLabel(text) ? { ...card, text: cardWords(text, card.text) } : { text };
  });
}

/** A field's path, which no other column of its table looks the same as. */
function columnPath(graph: SourceGraph, field: InputField) {
  const table = graph.sources.get(field.datasourceId)?.metadata.get(field);
  return fieldPath({
    ...field,
    column: columnWords(field.column, table?.relation.columns ?? []),
  });
}

// Approval and comparisons use the actual output names. The review says them
// as the question's own table does: a builder's are made by Novi, or keys it
// inherits from SQL. SQL's are the names whoever wrote it gave.
function reviewLabels(
  snapshot: Publication["questions"][number]["snapshot"],
  outputs: string[],
  known?: ReadonlyMap<string, string>,
) {
  if (snapshot.query.type === "native") return outputs;
  const labels = known ?? choiceLabels(snapshot.resultColumns);
  return outputs.map((name) => labels.get(name) ?? columnHint(name) ?? "Missing column");
}

/** Compare questions once each, including those reached only through another question. */
export function reviewQueries(
  before: Publication | undefined,
  after: Publication,
  context?: ReviewContext,
  /** What of it not everyone can see (`restrictedParts`). */
  restricted: Restricted = { board: false, cards: new Set() },
) {
  const prior = new Map(before?.questions.map((q) => [q.id, q]));
  const current = new Map(after.questions.map((q) => [q.id, q]));
  const sentences = new Map(
    [...prior.values(), ...current.values()].map((q) => [q.snapshot, q.sentence]),
  );
  const titleOf = (card: Extract<CardInput, { kind: "question" }>, from: typeof current) =>
    card.overrides?.title ?? from.get(card.questionId)?.snapshot.name;
  const layout = publishedLayout({ copy: after, publicationId: after.target.id });
  const places = context?.places ?? cardPlaces(layout);
  const wire = (cardId: string, parameterId: string, target: ParameterTarget) =>
    context?.wires.get(wireKey(cardId, parameterId, target)) ?? {
      label: filterDestination(target).label,
      fields: new Map<string, ChoiceField>(),
      needsValue: false,
    };
  const cards = layout.cards.filter((card) => card.kind === "question");
  const omitted = [...(context?.omitted ?? [])];
  const named = cardNames([
    ...cards.map((card) => ({
      id: card.id,
      title: titleOf(card, current) ?? "",
      place: places.get(card.id) ?? 1,
      lands: card.wiring?.map((w) => wire(card.id, w.parameterId, w.target).label),
    })),
    ...omitted.map(([id, { title }]) => ({ id, title, place: places.get(id) ?? 1 })),
  ]);
  const nameOf = (id: string) => named.get(id) ?? { text: "" };
  const was = before?.dashboard;
  const wasPlaced = was && cardPlaces(was);
  const wasNamed = cardNames(
    (was?.cards ?? []).flatMap((card) =>
      card.kind === "question"
        ? [
            {
              id: card.id,
              title: titleOf(card, prior) ?? "",
              place: wasPlaced?.get(card.id) ?? 1,
            },
          ]
        : [],
    ),
  );
  const names: HistoryNames = {
    collection: () => undefined,
    sentence: (q) => sentences.get(q) ?? null,
    question: (card, board) => titleOf(card, board === was ? prior : current),
    place: (card, board) => (board === was ? wasNamed : named).get(card.id)?.place,
  };
  const controls = layout.parameters.map((parameter) => ({
    parameter,
    cards: [] as PublicPreview["contents"]["controls"][number]["cards"],
    fields: new Map<string, ChoiceField & { card: CardName }>(),
  }));
  const byId = new Map(controls.map((control) => [control.parameter.id, control]));
  for (const card of cards) {
    const name = nameOf(card.id);
    const wiring = card.wiring ?? [];
    // A card a filter reaches twice has no answer when either place needs the value.
    const needing = new Set(
      wiring.flatMap(({ parameterId, target }) =>
        wire(card.id, parameterId, target).needsValue ? [parameterId] : [],
      ),
    );
    for (const { parameterId, target } of wiring) {
      const control = byId.get(parameterId);
      if (!control) continue;
      const { label, fields } = wire(card.id, parameterId, target);
      const needsValue = !control.parameter.required && needing.has(parameterId);
      control.cards.push({
        ...name,
        text: cardWords(name.text, label),
        ...(needsValue ? { needsValue } : {}),
      });
      for (const [id, field] of fields) {
        if (!control.fields.has(id)) control.fields.set(id, { ...field, card: name });
      }
    }
  }
  const labelled = (id: string, ...of: [Publication["questions"][number]["snapshot"], string[]]) =>
    reviewLabels(...of, context?.labels.get(id));
  const contents: PublicPreview["contents"] = {
    controls: controls.map(({ parameter, cards, fields }) => ({
      parameter,
      cards,
      fields: choiceNames(fields),
    })),
    cards:
      after.dashboard?.cards.map((card) => {
        if (card.kind === "question") return { ...nameOf(card.id), questionId: card.questionId };
        if (card.kind === "link") return { text: cardWords(card.title ?? "", card.url) };
        return { text: card.text };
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
        outputs: after.version === 2 ? labelled(id, snapshot, after.outputs[id] ?? []) : [],
      };
    }),
  };
  const left = omitted.map(([id, { why }]) => ({ ...nameOf(id), why }));
  const careFor = (holds: (id: string, reads: readonly SourceGraph[]) => boolean) =>
    cards.flatMap(({ id }) => {
      const reads = context?.reads.get(id)?.graphs ?? [];
      return holds(id, reads) ? [nameOf(id)] : [];
    });
  const broken: PublicPreview["care"]["broken"] = [];
  if (after.version === 2)
    for (const { id, snapshot } of after.questions) {
      const outputs = after.outputs[id] ?? [];
      const title = snapshot.name;
      // Output lists are sorted. A repeated name can close a card even
      // when the set of names seen by the administrator is unchanged.
      const repeated = outputs.filter((name, i) => i > 0 && outputs[i - 1] === name);
      if (repeated.length)
        broken.push({
          text: `“${title}” cannot answer because its SQL repeats`,
          names: [...new Set(repeated)],
        });
      if (!outputs.length) broken.push(`“${title}” cannot show any columns`);
    }
  const review = {
    contents,
    omitted: left,
    care: {
      closed: restricted.board,
      restricted: careFor((id) => restricted.cards.has(id)),
      rows: careFor((_, [own]) => own !== undefined && listsSingleRows(own)),
      sql: careFor((_, [own]) => own?.readsNative === true),
      broken,
    },
  };
  if (before?.version === after.version && before.contentHash === after.contentHash)
    return { ...review, changes: [], queries: [] };
  const changes: PublicPreview["changes"] =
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
      : [];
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
    if (before && after.version === 2) {
      const outputs = after.outputs[q.id] ?? [];
      const previous = before.version === 2 ? before.outputs[q.id] : undefined;
      const now = new Set(outputs);
      const then = new Set(previous);
      const added = [...now].filter((name) => !then.has(name));
      const removed = [...then].filter((name) => !now.has(name));
      const title = q.snapshot.name;
      if (now.size === outputs.length && previous && previous.length !== then.size)
        changes.push(`“${title}” returns distinct column names`);
      if (!previous) {
        if (outputs.length)
          changes.push({ text: `Shows ${title}`, names: labelled(q.id, q.snapshot, outputs) });
      } else if (added.length)
        changes.push({
          text: `Shows ${added.length === 1 ? "a column" : "columns"} added to ${title}`,
          names: labelled(q.id, q.snapshot, added),
        });
      if (removed.length)
        changes.push({
          text: `Stops showing columns of ${title}`,
          names: reviewLabels(old?.snapshot ?? q.snapshot, removed),
        });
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
  return { ...review, changes, queries };
}

/**
 * What a visitor first meets a filter set to: its default, which may be one
 * end of a range alone. One with none is asked for before anything is drawn,
 * so it stands for the least a number says: a range where it takes a range.
 */
const firstValue = (parameter: Parameter): ParameterValue => {
  const { default: first = null } = parameter;
  if (hasValue(first)) return first;
  if (parameter.type !== "number") return null;
  return parameterOperator(parameter) === "between" ? [0, 1] : 0;
};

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
  // Together, for every caller reads as of one moment: none of it can change between two cards.
  const shown = (board?.cards ?? []).flatMap((card) =>
    card.kind === "question" ? [card.questionId] : [],
  );
  await scope.loadQuestions(shown);
  await scope.decideViewable(shown);
  const questionParameters: Publication["questionParameters"] = [];
  const required = new Map<string, Publication["questionParameters"]>();
  /** The variables each SQL question cannot run without. */
  const needs = new Map<string, ReadonlySet<string>>();
  const remembered: Candidate["remembered"] = {};
  const reviewKeys = new Map<string, StoredColumns>();
  const inputs: Candidate["inputs"] = {};
  const outputs: Candidate["outputs"] = {};
  const questions = new Map<string, Publication["questions"][number]>();
  const tables = new Map<string, { datasourceId: string; name: string }>();
  const nativeSources = new Map<string, string>();
  const omitted: string[] = [];
  const cards: CardInput[] = [];
  const wires = new Map<string, WireReview>();
  const leftOut = new Map<string, { title: string; why: string }>();
  const labels = new Map<string, ReadonlyMap<string, string>>();
  const reads = new Map<string, Published>();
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
    const needsValue = target.type === "tag" && needs.get(questionId)?.has(target.name) === true;
    wires.set(wireKey(cardId, parameter.id, target), { label, fields: names, needsValue });
    if (!listsTargets(parameter)) return;
    const role = direct ? null : [questionId, targetKey(target)];
    for (const { fields } of publishedFields(graph, { target })) {
      for (const field of fields) {
        if (field.role !== "value") continue;
        const { datasourceId, schema, table, column } = field;
        names.set(JSON.stringify([datasourceId, schema, table, column, role]), {
          path: direct ? columnPath(graph, field) : `${columnPath(graph, field)} · ${label}`,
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
      needs.set(q.id, new Set(parameters.filter((p) => p.required).map((p) => p.id)));
      const missing = parameters.filter((p) => p.required && !hasValue(p.default));
      if (missing.length) required.set(q.id, missing);
    }
    outputs[q.id] = columns.map((c) => c.reportedName ?? c.name).sort();
    labels.set(q.id, choiceLabels(columns.map((c) => ({ ...c, name: c.reportedName ?? c.name }))));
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
        remembered[id] = digestOf(plainForm(stored.row.resultColumns));
        stored.row.resultColumns = observed.columns;
      }
    }
  const authorized = new Map<string, SourceGraph>();
  const visitors = new ReviewedScope(scope);
  /**
   * What to do before a question's bins can be shared, in words; null where
   * a visitor has a width for each of them, in a filter or a formula too,
   * as the page opens and whichever filters they clear. They are given no
   * table's range, and may clear a filter that is not required.
   */
  const unsized = async (
    { id, query }: QuestionRow,
    label: string,
    graph: SourceGraph,
    wiring: ParameterWiring[],
  ) => {
    const asked = [query, ...[...graph.questions.values()].map(({ row }) => row.query)];
    if (!asked.some(asksForBins)) return null;
    /** The bins with no width where only the filters `on` hold: whether each is a grouping shown. */
    const without = async (on: (parameter: Parameter) => boolean) => {
      const values: ParameterValues = {};
      for (const { parameter } of wiring)
        values[parameter.id] = on(parameter) ? firstValue(parameter) : null;
      const bound = applyParameters(query, wiring, values).query;
      const { root, questions: read } = await resolveSources(visitors, bound, {
        rootQuestionId: id,
        rootScope: "all",
        resolve: ({ engine }) => sourceOptions(services, services.engines.get(engine)?.dialect),
      });
      const last = root.resolved ? root.resolved.stages.length - 1 : 0;
      const grouping = (path: string) =>
        path.startsWith(`stages[${last}].breakouts[`) && path.endsWith("].expr.options");
      return [root, ...read.values()].flatMap((node) =>
        (node.resolved?.diagnostics ?? [])
          .filter(({ code }) => code === "unknown-range")
          .map(({ path }) => node === root && grouping(path)),
      );
    };
    const found = await without(({ required }) => required === true);
    if (found.length === 0) return null;
    const give = `Give the bins of “${label}” a width`;
    if (!found.every((shown) => shown)) return `${give} before you share it.`;
    const optional = wiring.map(({ parameter }) => parameter).filter((p) => !p.required);
    for (const { id: only, name: filter } of optional) {
      const left = await without((p) => p.required === true || p.id === only);
      if (left.length === 0)
        return `${give}, or make the filter “${filter}” required, before you share it.`;
    }
    return `${give}, or filter them to a range, before you share it.`;
  };
  const include = async (id: string, card?: Extract<CardInput, { kind: "question" }>) => {
    let label = card ? card.overrides?.title : name;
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
      const wired: { parameter: Parameter; target: ParameterTarget; graph: SourceGraph }[] = [];
      for (const wire of card?.wiring ?? []) {
        const parameter = board?.parameters.find((p) => p.id === wire.parameterId);
        if (!parameter) throw new NoviError("invalid-query", "This filter is unavailable.");
        wired.push({
          parameter,
          target: wire.target,
          graph: await authorizeWire(services, checker, q.query, parameter, wire.target),
        });
      }
      const repair = await unsized(q, label, graph, wired);
      if (repair !== null)
        throw new NoviError("invalid-query", repair, { details: { questionId: q.id } });
      remember(q, graph, graph.root.resolved);
      inspect(graph);
      for (const wire of wired) {
        inspect(wire.graph);
        recordWire(wire.parameter, wire.target, wire.graph, card?.id ?? id, id);
      }
      const { collectionId, dashboardId } = q;
      reads.set(card?.id ?? id, {
        place: board && dashboardId === target.id ? undefined : { collectionId, dashboardId },
        graphs: [graph, ...wired.map((wire) => wire.graph)],
      });
      if (card) cards.push(card);
    } catch (error) {
      if (!card || !isNoviError(error) || !cannotPublish(error)) throw error;
      leftOut.set(card.id, { title: label ?? "", why: error.message });
      omitted.push(label || `Card ${(board?.cards.indexOf(card) ?? 0) + 1}`);
    }
  };
  if (board) {
    const giveWay = givingWay();
    for (const card of board.cards) {
      // With the questions read, little of it waits for the database.
      await giveWay();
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
  const context: ReviewContext = {
    wires,
    omitted: leftOut,
    labels,
    reads,
    board: board && {
      place: { collectionId: board.collectionId, dashboardId: null },
      graphs: [],
    },
    places: board && cardPlaces(board),
  };
  return { copy, preview, context };
}
