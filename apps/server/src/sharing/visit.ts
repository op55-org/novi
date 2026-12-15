import {
  type CardInput,
  col,
  isNoviError,
  NoviError,
  newId,
  type ParameterValues,
  type Publication,
  type PublicPage,
  publicPageSchema,
} from "@novi/core";
import { parameterFilter, sameExpr } from "@novi/query";
import { accessFor } from "../access/checker.ts";
import type { openPublicLink } from "../access/public-links.ts";
import type { QuestionRow } from "../content/items.ts";
import { publishedColumns } from "../pipeline/native-names.ts";
import { type RunEnvironment, runHeld } from "../pipeline/run.ts";
import { QueryScope, type StoredQuestion } from "../pipeline/scope.ts";
import { eventStream } from "../pipeline/stream.ts";
import { parameterValues } from "../pipeline/values.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";

type Visit = Awaited<ReturnType<typeof openPublicLink>>;
type Card = Extract<CardInput, { kind: "question" }>;
const invalid = () =>
  new NoviError("invalid-request", "Choose a question and filter values from this page.");

/** Substitute the publication's graph at the pipeline's saved-question boundary. Never fall through to live questions. */
class PublishedScope extends QueryScope {
  readonly #rows = new Map<string, QuestionRow>();
  constructor(services: Services, { copy, subject }: Visit) {
    super(services.db, accessFor(services, subject));
    for (const { id, revision, snapshot } of copy.questions) {
      const { query } = snapshot;
      this.#rows.set(id, {
        ...snapshot,
        id,
        revision,
        queryType: query.type,
        datasourceId: query.datasourceId,
        sortKey: "",
        createdBy: null,
        updatedBy: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        archivedAt: null,
        archivedBy: null,
        depth: null,
        builtOn: null,
        readTables: null,
        readsBasis: null,
      });
    }
  }
  override async stored(id: string): Promise<StoredQuestion | undefined> {
    const row = this.#rows.get(id);
    if (!row) return undefined;
    // Only the columns of this exact SQL are live. Keep the published query,
    // placement and revision even when the saved question moved or was edited.
    if (row.query.type === "native") {
      const live = await super.stored(id);
      if (live && sameExpr(row.query, live.row.query))
        row.resultColumns = publishedColumns(row.resultColumns, live.row.resultColumns);
    }
    return { row, trashed: false };
  }
  override async canViewQuestion(row: QuestionRow) {
    return this.#rows.get(row.id) === row;
  }
}

function layout({
  copy,
  publicationId,
}: Visit): Pick<NonNullable<Publication["dashboard"]>, "name" | "cards" | "parameters" | "tabs"> {
  const { dashboard, target } = copy;
  if (dashboard) return dashboard;
  const q = copy.questions.find((q) => q.id === target.id)?.snapshot;
  if (!q) throw invalid();
  const parameters = copy.questionParameters;
  const card: Card = {
    id: publicationId,
    questionId: target.id,
    kind: "question",
    x: 0,
    y: 0,
    w: 24,
    h: 12,
    tabId: null,
    wiring: parameters.map((p) => ({ parameterId: p.id, target: { type: "tag", name: p.id } })),
  };
  return { name: q.name, tabs: [], parameters, cards: [card] };
}

/** Build the visitor document by inclusion. Question ids, tag targets and source metadata stay on the server. */
export async function publicPage(services: Services, visit: Visit): Promise<PublicPage> {
  const { copy, publicationId } = visit;
  const { name, parameters, tabs, cards } = layout(visit);
  const { reportTimeZone } = await readInstanceSettings(services.db);
  const questions = new Map(copy.questions.map((q) => [q.id, q.snapshot]));
  return publicPageSchema.parse({
    publicationId,
    timeZone: reportTimeZone,
    name,
    kind: copy.target.kind,
    tabs,
    parameters,
    cards: cards.map((card) => {
      if (card.kind !== "question") return card;
      const { questionId, overrides, wiring, ...box } = card;
      const q = questions.get(questionId);
      if (!q) throw invalid();
      return {
        ...box,
        title: overrides?.title ?? q.name,
        visualization: overrides?.visualization ?? q.visualization,
        filters: [...new Set(wiring?.map((w) => w.parameterId))],
      };
    }),
  });
}

/** A run request is interpreted only against the page that supplied the controls. */
function inputs(visit: Visit, input: { publicationId: string; parameters: ParameterValues }) {
  if (visit.publicationId !== input.publicationId)
    throw new NoviError("conflict", "This page changed. Reload it to see the published version.");
  const { parameters, cards } = layout(visit);
  const known = new Map(parameters.map((p) => [p.id, p]));
  for (const [id, value] of Object.entries(input.parameters)) {
    const p = known.get(id);
    if (!p) throw invalid();
    const filter = parameterFilter(p, col("value"), value);
    if (filter && "error" in filter) throw invalid();
  }
  return { parameters, cards: cards.filter((c): c is Card => c.kind === "question") };
}

function failure(error: unknown) {
  if (isNoviError(error) && error.code === "rate-limited")
    return new NoviError("rate-limited", "Busy. Try again in a moment.");
  return new NoviError("unavailable", "This question cannot be shown.");
}

function environment(services: Services, visit: Visit, signal: AbortSignal): RunEnvironment {
  return {
    services,
    subject: visit.subject,
    scope: new PublishedScope(services, visit),
    now: services.clock.now().getTime(),
    signal,
  };
}

/** Stream only the answer's rows and drawing columns. No table windows or database diagnostics. */
export function publicRun(
  services: Services,
  visit: Visit,
  input: { publicationId: string; cardId: string; parameters: ParameterValues },
  requestSignal: AbortSignal,
) {
  const { cards, parameters } = inputs(visit, input);
  const card = cards.find((c) => c.id === input.cardId);
  if (!card) throw invalid();
  const wiring = card.wiring?.map((w) => {
    const parameter = parameters.find((p) => p.id === w.parameterId);
    if (!parameter) throw invalid();
    return { parameter, target: w.target };
  });
  const { heartbeatMs, stallMs } = services.pipeline.limits;
  return eventStream(
    {
      requestSignal,
      heartbeatMs,
      stallMs,
      validate: services.validateResponses,
      logger: services.logger,
    },
    async (writer, signal) => {
      const runId = newId();
      await writer.emit({ type: "started", runId });
      try {
        const held = await runHeld(
          { ...environment(services, visit, signal), progress: (state) => writer.state("", state) },
          {
            runId,
            kind: visit.copy.dashboard ? "card" : "question",
            origin: "saved",
            source: { type: "question", questionId: card.questionId },
            ...(visit.copy.dashboard ? { dashboardId: visit.copy.target.id, wiring } : {}),
            values: input.parameters,
          },
        );
        try {
          const {
            readsOn: _reads,
            sealedColumns: _seal,
            textEquality: _equality,
            ...answer
          } = held.result;
          await writer.result({
            ...answer,
            columns: answer.columns.map(
              ({ field: _field, databaseType: _type, ...column }) => column,
            ),
          });
        } finally {
          held.release();
        }
      } catch (error) {
        throw failure(error);
      }
    },
  );
}

/** The pipeline decides each copied question whole before it can supply a choice. */
export async function publicValues(
  services: Services,
  visit: Visit,
  input: {
    publicationId: string;
    filterId: string;
    limit?: number | undefined;
    parameters: ParameterValues;
    search?: string | undefined;
  },
  signal: AbortSignal,
) {
  const { cards, parameters } = inputs(visit, input);
  if (!parameters.some((p) => p.id === input.filterId)) throw invalid();
  try {
    return await parameterValues(
      environment(services, visit, signal),
      visit.copy.target.id,
      input.filterId,
      input.search,
      input.limit,
      input.parameters,
      {
        standalone: !visit.copy.dashboard,
        parameters,
        cards: cards.map((c) => ({ questionId: c.questionId, wiring: c.wiring ?? [] })),
      },
    );
  } catch (error) {
    throw failure(error);
  }
}
