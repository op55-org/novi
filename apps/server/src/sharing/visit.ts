import {
  type CardInput,
  isNoviError,
  NoviError,
  newId,
  type ParameterValues,
  type Publication,
  type PublicPage,
  publicPageSchema,
} from "@novi/core";
import { controlParameter, filteredNeeds, visitorMayAsk } from "@novi/query";
import { accessFor } from "../access/checker.ts";
import type { openPublicLink } from "../access/public-links.ts";
import { needsOf } from "../content/needs.ts";
import { type RunEnvironment, type RunSpec, runHeld } from "../pipeline/run.ts";
import { eventStream } from "../pipeline/stream.ts";
import { parameterValues } from "../pipeline/values.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { PublishedScope } from "./scope.ts";

type Visit = Awaited<ReturnType<typeof openPublicLink>>;
type Card = Extract<CardInput, { kind: "question" }>;
const invalid = () =>
  new NoviError("invalid-request", "Choose a question and filter values from this page.");

/** The controls and wiring used for visits, publication review and upload impact. */
export function publishedLayout({
  copy,
  publicationId,
}: {
  copy: Publication;
  publicationId: string;
}): Pick<NonNullable<Publication["dashboard"]>, "name" | "cards" | "parameters" | "tabs"> {
  const { dashboard, target } = copy;
  if (dashboard) return { ...dashboard, parameters: dashboard.parameters.map(controlParameter) };
  const q = copy.questions.find((q) => q.id === target.id)?.snapshot;
  if (!q) throw invalid();
  const parameters = copy.questionParameters.map(controlParameter);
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
  const { name, parameters, tabs, cards } = publishedLayout(visit);
  const { reportTimeZone } = await readInstanceSettings(services.db);
  const questions = new Map(copy.questions.map((q) => [q.id, q.snapshot]));
  const needsIn = await needsOf(
    services,
    [...questions.values()].map((q) => q.query),
  );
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
      // By the ids of the page's own filters: a value none of them gives is not told of.
      const needs = filteredNeeds(needsIn(q.query).needs ?? [], wiring ?? [], parameters)
        .filter(({ filters }) => filters.length > 0)
        .map(({ filters, hasDefault }) => ({ filters: filters.map((p) => p.id), hasDefault }));
      return {
        ...box,
        title: overrides?.title ?? q.name,
        visualization: overrides?.visualization ?? q.visualization,
        filters: [...new Set(wiring?.map((w) => w.parameterId))],
        ...(needs.length === 0 ? {} : { needs }),
      };
    }),
  });
}

/** A run request is interpreted only against the page that supplied the controls. */
function inputs(visit: Visit, input: { publicationId: string; parameters: ParameterValues }) {
  if (visit.publicationId !== input.publicationId)
    throw new NoviError("conflict", "This page changed. Reload it to see the published version.");
  const { parameters, cards } = publishedLayout(visit);
  const known = new Map(parameters.map((p) => [p.id, p]));
  for (const [id, value] of Object.entries(input.parameters)) {
    const p = known.get(id);
    if (!p || !visitorMayAsk(p, value)) throw invalid();
  }
  return { parameters, cards: cards.filter((c): c is Card => c.kind === "question") };
}

function failure(error: unknown) {
  if (isNoviError(error) && error.code === "rate-limited")
    return new NoviError("rate-limited", "Busy. Try again in a moment.");
  // The review lets no bins through that a visitor's filters could leave without a width, but for a
  // required range given by one end.
  if (isNoviError(error) && isUnknownRange(error.details?.diagnostics))
    return new NoviError("invalid-query", "Choose where the range starts and where it ends.");
  return new NoviError("unavailable", "This question cannot be shown.");
}

const isUnknownRange = (diagnostics: unknown): boolean =>
  Array.isArray(diagnostics) &&
  diagnostics.some((each: { code?: unknown }) => each.code === "unknown-range");

function environment(services: Services, visit: Visit, signal: AbortSignal): RunEnvironment {
  return {
    services,
    subject: visit.subject,
    scope: new PublishedScope(services.db, accessFor(services, visit.subject), visit.copy),
    now: services.clock.now().getTime(),
    signal,
  };
}

/** The same saved query and projection for a visitor and a file impact check. */
export function publishedRun(copy: Visit["copy"], questionId: string): RunSpec {
  return {
    confirmed: copy.outputs[questionId] ?? [],
    kind: copy.dashboard ? "card" : "question",
    origin: "saved",
    source: { type: "question", questionId },
    ...(copy.dashboard ? { dashboardId: copy.target.id } : {}),
  };
}

/** Fail closed if expansion or the engine changes a visible name. */
export function publishedNames(
  columns: readonly { name: string; reportedName?: string | undefined }[],
  approved: readonly string[],
) {
  const allowed = new Set(approved);
  const names = columns.map((c) => c.reportedName ?? c.name);
  if (names.some((name) => !allowed.has(name))) throw invalid();
  return names;
}

/** Stream only the answer's rows and drawing columns. No table windows, estimates, or database diagnostics. */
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
            ...publishedRun(visit.copy, card.questionId),
            ...(visit.copy.dashboard ? { wiring } : {}),
            values: input.parameters,
          },
        );
        try {
          const {
            readsOn: _reads,
            sealedColumns: _seal,
            textEquality: _equality,
            someRows,
            ...answer
          } = held.result;
          publishedNames(answer.columns, visit.copy.outputs[card.questionId] ?? []);
          await writer.result({
            ...answer,
            // That they are some of a table's rows, and not of how many: its size was not published.
            ...(someRows === undefined ? {} : { someRows: { of: null } }),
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
