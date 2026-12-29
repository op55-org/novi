import { runRoutes } from "@novi/core";
import { accessFor } from "../access/checker.ts";
import { downloadOutcome } from "../access/downloads.ts";
import type { Router } from "../http/router.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { downloadAdHoc, downloadCard, downloadQuestion } from "./download.ts";
import {
  runAdHoc,
  runDashboard,
  runDashboardDraft,
  runQuestion,
  statementOf,
} from "./operations.ts";
import { PASS_BUDGET_MS, PROFILE_JOB, profileDatasource, profilesApart } from "./profile.ts";
import type { RunEnvironment } from "./run.ts";
import { scopeFor } from "./scope.ts";
import { eventStream } from "./stream.ts";
import { fieldValues, parameterValues } from "./values.ts";
import { cardWindow, queryWindow, questionWindow, type WindowRequest } from "./windows.ts";

/**
 * The run routes and the profiling job. Streaming runs answer with
 * `RunEvent`s as JSON lines (see `stream.ts`); the others with JSON.
 */
export function registerPipeline(router: Router, services: Services): void {
  /** What a request's runs share: one subject, one access checker, one "now", the request's signal. */
  const environment = (subject: UserSubject, signal: AbortSignal): RunEnvironment => {
    const checker = accessFor(services, subject);
    return {
      services,
      subject,
      scope: scopeFor(services, checker),
      signal,
      now: services.clock.now().getTime(),
    };
  };
  const stream = (requestSignal: AbortSignal, work: Parameters<typeof eventStream>[1]) =>
    eventStream(
      {
        requestSignal,
        heartbeatMs: services.pipeline.limits.heartbeatMs,
        stallMs: services.pipeline.limits.stallMs,
        validate: services.validateResponses,
        logger: services.logger,
      },
      work,
    );

  router.streamRoute(runRoutes.question, async ({ subject, params, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      runQuestion(environment(subject, signal), writer, params.id, body.parameters ?? {}, {
        fresh: body.fresh,
      }),
    ),
  );
  router.streamRoute(runRoutes.dashboard, async ({ subject, params, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      body.draft
        ? runDashboardDraft(
            environment(subject, signal),
            writer,
            { id: params.id },
            body.draft,
            body.cardIds,
            body.parameters ?? {},
            { fresh: body.fresh },
          )
        : runDashboard(
            environment(subject, signal),
            writer,
            params.id,
            body.cardIds,
            body.parameters ?? {},
            { fresh: body.fresh },
          ),
    ),
  );
  router.streamRoute(runRoutes.newDashboard, async ({ subject, params, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      runDashboardDraft(
        environment(subject, signal),
        writer,
        { collectionId: params.id },
        body.draft,
        body.cardIds,
        body.parameters ?? {},
        { fresh: body.fresh },
      ),
    ),
  );
  router.streamRoute(runRoutes.adHoc, async ({ subject, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      runAdHoc(environment(subject, signal), writer, body.query, body.parameters ?? {}, {
        fresh: body.fresh,
        draftOf: body.draftOf,
      }),
    ),
  );
  /** What a window route's body asks, beside what is read. */
  const windowRequest = (body: {
    view: WindowRequest["view"];
    window: WindowRequest["window"];
    reading: string | null;
    fresh?: boolean | undefined;
    parameters?: WindowRequest["values"] | undefined;
    columns?: string | undefined;
  }): WindowRequest => ({
    view: body.view,
    window: body.window,
    reading: body.reading,
    fresh: body.fresh,
    values: body.parameters ?? {},
    columns: body.columns,
  });
  router.streamRoute(runRoutes.questionWindow, async ({ subject, params, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      questionWindow(
        environment(subject, signal),
        writer,
        params.id,
        body.revision,
        windowRequest(body),
      ),
    ),
  );
  router.streamRoute(runRoutes.cardWindow, async ({ subject, params, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      cardWindow(
        environment(subject, signal),
        writer,
        params.id,
        params.cardId,
        { dashboard: body.revision, question: body.questionRevision },
        windowRequest(body),
      ),
    ),
  );
  router.streamRoute(runRoutes.queryWindow, async ({ subject, body, c }) =>
    stream(c.req.raw.signal, (writer, signal) =>
      queryWindow(environment(subject, signal), writer, body.query, windowRequest(body)),
    ),
  );
  router.streamRoute(runRoutes.downloadQuestion, async ({ subject, params, body, c }) =>
    downloadQuestion(
      environment(subject, c.req.raw.signal),
      params.id,
      body.revision,
      body.parameters ?? {},
      body.format,
      body,
    ),
  );
  router.streamRoute(runRoutes.downloadCard, async ({ subject, params, body, c }) =>
    downloadCard(
      environment(subject, c.req.raw.signal),
      params.id,
      params.cardId,
      { dashboard: body.revision, question: body.questionRevision },
      body.parameters ?? {},
      body.format,
      body,
    ),
  );
  router.streamRoute(runRoutes.downloadAdHoc, async ({ subject, body, c }) =>
    downloadAdHoc(
      environment(subject, c.req.raw.signal),
      body.query,
      body.parameters ?? {},
      body.format,
      body,
    ),
  );
  router.route(runRoutes.downloadOutcome, async ({ subject, params }) =>
    downloadOutcome(services.db, subject, params.id),
  );
  router.route(runRoutes.sql, async ({ subject, body, c }) =>
    statementOf(environment(subject, c.req.raw.signal), body.query),
  );
  router.route(runRoutes.fieldValues, async ({ subject, params, query, c }) =>
    fieldValues(
      environment(subject, c.req.raw.signal),
      params.id,
      query.search,
      query.limit,
      query.fresh === "true",
    ),
  );
  router.route(runRoutes.parameterValues, async ({ subject, params, body, c }) =>
    parameterValues(
      environment(subject, c.req.raw.signal),
      params.id,
      params.parameterId,
      body.search,
      body.limit,
      body.parameters ?? {},
      undefined,
      body.fresh,
    ),
  );

  services.jobs.register(
    PROFILE_JOB,
    async (payload, run) => {
      const id = payload.datasourceId;
      if (typeof id !== "string") throw new Error("A profile job needs a datasourceId.");
      await services.jobs.release(services.db, run.id);
      await profileDatasource(services, id, undefined, run.signal);
    },
    // One at a time, beside the other work, which a pass over a slow source would hold up. A
    // pass stops itself at its budget; the deadline is the backstop.
    { concurrency: 1, timeoutMs: PASS_BUDGET_MS + 5 * 60_000, mayTake: profilesApart },
  );
}
