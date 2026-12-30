import type {
  CollectionNode,
  DataAudience,
  DatasourceSummary,
  ErrorCode,
  FilterValues,
  InstanceSettings,
  Item,
  Me,
  NativeQuery,
  ParameterValues,
  Query,
  Question,
  QuestionInfo,
  ResultSet,
  RunEvent,
  SqlStatement,
  StructuredQuery,
  TableMetadata,
} from "@novi/core";
import {
  DEFAULT_INSTANCE_SETTINGS,
  idSchema,
  invalidRequest,
  NoviError,
  queryInputSchema,
  querySchema,
  questionRoutes,
  runRoutes,
  settingsForEveryone,
  viewSortSchema,
} from "@novi/core";
import {
  builtinFunctions,
  compareVersions,
  extraStatement,
  hasErrors,
  hasValue,
  isCombined,
  lex,
  outputColumns,
  type PlanQuestion,
  requiredMetadata,
  resolve,
  resolvedSentence,
  templateTags,
} from "@novi/query";
import type { WindowsFixture } from "@novi/viz/fixtures";
import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createNoviApp, NoviApp } from "../../src/app/create.tsx";
import { KeptWork } from "../../src/app/keep.ts";
import { draftAddress, type QuestionDraft } from "../../src/features/questions/draft.ts";
import { type QuestionMetadata, questionMetadata } from "../../src/features/questions/metadata.ts";
import { me } from "../admin/harness.tsx";
import { Gate, resultOf, stream } from "../dashboards/harness.tsx";
import { FakeFiles, LIMITS } from "../files.ts";
import { BO, PASSWORD } from "../people.ts";
import { needsIn } from "../sql-variables.ts";
import {
  savedListAnswer,
  tableFieldsAnswer,
  tableListAnswer,
  tableSearchAnswer,
} from "../tables.ts";
import { registry } from "../visualization/harness.tsx";
import { readOf, windowAsk, windowStream } from "../windows.ts";
import {
  type Answer,
  type Call,
  listScope,
  messageOf,
  ok,
  partOf,
  readRequest,
  refuse,
  Wire,
} from "../wire.ts";
import { customers, DATASOURCE, datasource, orders } from "./fixtures.tsx";

/**
 * The app at a question, over a Novi API held in memory: the real router,
 * shell, and page. It answers as the server does: a change is refused when
 * the person may not change the question or its query, or may not add to
 * the collection it goes to, and is checked against the revision, which
 * someone else can move on in between (`saveAsSomeoneElse`); a run is
 * refused when it reads what the person may not run, or uses a function
 * the engine that computes it lacks: the data source's, or the one that
 * combines data sources, through whatever saved questions it reads.
 * Every change it accepts acts when it arrives and can be answered late,
 * failed, and answered out of order (`wire.hold`, `wire.interrupt`,
 * `wire.failWhile`); runs stream and can answer late (`runsGate`). It
 * signs people in and out, and with no one signed in it refuses every
 * request but the status and signing in as `unauthenticated`, runs and
 * downloads included, as the server does.
 */

const NOW = "2026-12-05T10:00:00.000Z";
const copyOfSchema = z.strictObject({ id: idSchema, revision: z.number().int().min(1) });
export const COLLECTION_ID = "0193b000-0000-7000-8000-000000000002";
/** Another collection the person may add to. */
export const OTHER_COLLECTION_ID = "0193b000-0000-7000-8000-000000000003";

/** A saved question on the sample shop at revision 1. */
export function savedQuestion(id: string, name: string, query: Query): Question {
  return {
    id,
    name,
    description: null,
    collectionId: COLLECTION_ID,
    dashboardId: null,
    datasourceId: DATASOURCE,
    query,
    visualization: { type: "auto", settings: {} },
    resultColumns: [],
    revision: 1,
    archived: false,
    createdBy: null,
    updatedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
    canEditQuery: true,
    audience: { kind: "personal" },
  };
}

/** A question as the server answers it: with what its SQL cannot run without. */
const told = (question: Question): Question => ({ ...question, ...needsIn(question.query) });

/**
 * A run the page asked for: of a saved question by id, or of a query it
 * sent: a built one (`query`) or SQL (`sql`, with its tags' values).
 */
export interface QuestionRunCall {
  questionId: string | null;
  query: StructuredQuery | null;
  fresh: boolean;
  sql?: NativeQuery | null | undefined;
  /** For a query it sent: the saved question it is a draft of, where it named one. */
  draftOf?: string | undefined;
  /** The values of a SQL question's tags, by name, as sent; undefined when none were. */
  parameters?: ParameterValues | undefined;
}

/** A run of `sent`, as the fake records it. */
function runOf(
  sent: Query | null | undefined,
  extra: Partial<QuestionRunCall> = {},
): QuestionRunCall {
  return {
    questionId: null,
    query: sent?.type === "structured" ? sent : null,
    sql: sent?.type === "native" ? sent : null,
    fresh: false,
    ...extra,
  };
}

/**
 * The columns of an answer of SQL as the fake seals them: for its text and
 * values, as the server's seal opens only for the same statement.
 */
function sealedColumnsOf(sql: NativeQuery, parameters: ParameterValues | undefined): string {
  return `sealed:${JSON.stringify({ text: sql.text, parameters: parameters ?? {} })}`;
}

/** The server's words for a query the person may see saved questions on but not build. */
const NOT_YOURS_TO_BUILD =
  "You may see saved questions on this data, but not build your own on it. Ask an administrator for query access.";

let made = 0;
/** A fresh id for a question the fake makes. */
function newQuestionId(): string {
  made += 1;
  return `0193b000-0000-7000-8000-${String(0xc000 + made).padStart(12, "0")}`;
}

/** Ana, who asks the questions; her personal collection is the fake's first. */
export const ANA: Me = {
  ...me(false),
  user: { ...me(false).user, personalCollectionId: COLLECTION_ID },
};

export { BO, PASSWORD } from "../people.ts";

export class FakeQuestionApi {
  /** Who is signed in; null for no one. Ana's personal collection is the first below. */
  person: Me | null = ANA;
  /** Who may sign in, each with `PASSWORD`. */
  people: Me[] = [ANA, BO];
  questions = new Map<string, Question>();
  /** How many questions are built on each, by id; none when absent. */
  dependents = new Map<string, number>();
  /** The instance's settings. */
  settings: InstanceSettings = DEFAULT_INSTANCE_SETTINGS;
  /** Closed: a download's file sends its headings, and the rest once it is released. */
  filesGate = new Gate();
  /** The files downloads answer with, and how each ended. */
  files = new FakeFiles(this.filesGate);
  /** Dashboards search finds, with what the person may do to each. */
  dashboards: Item[] = [];
  tables: TableMetadata[] = [orders, customers];
  datasource: DatasourceSummary = datasource;
  /** The functions this server's questions may call. */
  functions = builtinFunctions();
  /** Other data sources the person may use, each with its tables; none of their questions. */
  others: { source: DatasourceSummary; tables: TableMetadata[] }[] = [];
  collections: CollectionNode[] = [
    {
      id: COLLECTION_ID,
      name: "Ana's personal collection",
      parentId: null,
      personalOwnerId: "01a24000-0000-7000-8000-000000000001",
      canEdit: true,
      hasChildren: false,
      audience: { kind: "personal" },
    },
    {
      id: OTHER_COLLECTION_ID,
      name: "Sales",
      parentId: null,
      personalOwnerId: null,
      canEdit: true,
      hasChildren: false,
      audience: { kind: "everyone" },
    },
  ];
  /**
   * Who of those who can open the question in a collection (by id) can see
   * its data, as the server would decide it from data grants, which the
   * fake does not keep; absent where everyone who can open it can.
   */
  dataSeen = new Map<string, DataAudience>();
  /** Whether a person (by id) can open a collection (by id); by default, one everyone can. */
  opens: (personId: string, collectionId: string) => boolean = (_person, collectionId) =>
    this.collections.find((node) => node.id === collectionId)?.audience.kind === "everyone";
  /**
   * Whether the server judged a first part of saved questions the person
   * may build on none of: it answers with no questions and a cursor.
   */
  savedEmptyFirst = false;
  /** The same for the first part of the tables listed. */
  tablesEmptyFirst = false;
  tableParts: readonly number[] = [];
  /** The values each field lists, by field id. */
  fieldValues = new Map<string, FilterValues>();
  /** What a run the server accepts answers: a result, or an error the server would send. */
  answer: (
    run: QuestionRunCall,
  ) => ResultSet | { code: string; message: string; details?: Record<string, unknown> } = () =>
    resultOf([], []);
  /** The statement a built query compiles to, for "View the SQL". */
  statement: (query: StructuredQuery) => SqlStatement = () => ({
    text: 'SELECT "orders"."id" FROM "orders" WHERE "orders"."status" = ?',
    params: ["paid"],
  });
  /** Closed: runs answer once it is released. */
  runsGate = new Gate();
  /** What a run says at once, before its answer: a heartbeat waiting for a place, say. */
  heartbeats: RunEvent[] = [];
  /** Every run asked for, the refused ones included. */
  runs: QuestionRunCall[] = [];
  /**
   * The rows a table that reads on reads a window at a time, through the
   * window routes; null answers every window as a server whose engine
   * cannot window (`unsupported`).
   */
  windows: WindowsFixture | null = null;
  /** Every window asked for, as its route and body arrived, the refused ones included. */
  windowCalls: { path: string; body: Record<string, unknown> | undefined }[] = [];
  /** The bodies of every change of a question sent, in the order they arrived. */
  updates: Record<string, unknown>[] = [];
  /** The bodies of every new question sent. */
  created: Record<string, unknown>[] = [];
  downloads: { path: string; body: Record<string, unknown> | undefined }[] = [];
  /** Requests other than runs and downloads: hold, fail, and interrupt them here. */
  readonly wire = new Wire((call) => this.route(call));
  /** Every request but runs and downloads, as the wire saw it. */
  get calls(): Call[] {
    return this.wire.calls;
  }

  callsTo(method: string, path: RegExp): Call[] {
    return this.wire.callsTo(method, path);
  }

  private readonly past = new Map<string, Question[]>();

  /** Reads with today's access. The save goes through the same checks and update as an edit. */
  private history(call: Call, id: string, version: number | undefined, restore: boolean): Answer {
    const current = this.questions.get(id);
    const missing = refuse(
      404,
      "not-found",
      "There is no such question, or you do not have access to it.",
    );
    if (!current || this.refusal(runOf(null, { questionId: id }))?.status === 403) return missing;
    const versions = [current, ...(this.past.get(id) ?? [])];
    const stamp = (q: Question) => ({
      revision: q.revision,
      at: q.updatedAt,
      by: q.updatedBy,
      restoredFrom: null,
    });
    const readable = (q: Question) =>
      this.refusal(runOf(null, { questionId: id }), q)?.status !== 403;
    const sentence = (q: Pick<Question, "query">) =>
      q.query.type === "native"
        ? null
        : resolvedSentence(resolve(q.query, this.known(this.everyTable()).provider));
    const snapshot = (q: Question) => ({ ...q, version: 1 as const });
    if (version === undefined) {
      const page = partOf(versions, call.query, `history-${this.person?.user.id}-${id}`, {
        sizes: [10],
      });
      if (!page) return refuse(400, "invalid-request", "The cursor is not valid.");
      return ok({
        entries: page.items.map((q) => {
          const before = versions.find((v) => v.revision === q.revision - 1);
          const available = readable(q);
          const summary =
            available && before && readable(before)
              ? compareVersions(snapshot(before), snapshot(q), {
                  question: () => undefined,
                  collection: (key) => this.collections.find((c) => c.id === key)?.name,
                  sentence,
                })
              : { changes: [], query: null };
          return { ...stamp(q), available, ...summary };
        }),
        nextCursor: page.nextCursor,
      });
    }
    const past = versions.find((q) => q.revision === version);
    if (!past || !readable(past)) return missing;
    const { name, description, query, visualization, resultColumns } = past;
    const canRestore = current.actions.edit && current.dashboardId === null;
    if (!restore)
      return ok({
        ...stamp(past),
        kind: "question",
        canRestore,
        question: { name, description, query, visualization, resultColumns },
        sentence: sentence(past),
      });
    if (!canRestore) return this.mayNotChange(current);
    if (call.body?.revision !== current.revision)
      return refuse(409, "conflict", "Someone saved this question after you read it.");
    const denied = this.saveRefusal(query);
    if (denied) return denied;
    const body = questionRoutes.update.body?.safeParse({
      name,
      description,
      query,
      visualization,
      revision: current.revision,
    });
    if (!body?.success)
      return refuse(400, "invalid-request", "Check the question's name and settings.");
    return this.route({ method: "PATCH", path: `/api/v1/questions/${id}`, body: body.data });
  }

  /** Someone else saves a question: its next revision, with these changes. */
  saveAsSomeoneElse(id: string, changes: Partial<Question>): Question {
    const current = this.questions.get(id);
    if (!current) throw new Error(`No question ${id}.`);
    const next = { ...current, ...changes, revision: current.revision + 1 };
    this.past.set(id, [current, ...(this.past.get(id) ?? [])]);
    this.questions.set(id, next);
    return next;
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = readRequest(input, init);
    if (request instanceof Response) return request;
    const { url, method, body } = request;
    const route = `${method} ${url.pathname}`;
    const signal = init?.signal ?? null;

    const savedRun = /^POST \/api\/v1\/questions\/([^/]+)\/run$/.exec(route);
    const adHoc = route === "POST /api/v1/queries/run";
    const download = /^POST \/api\/v1\/(questions\/[^/]+|queries)\/download$/.test(route);
    if ((savedRun || adHoc || download) && this.person === null) {
      const refused = refuse(401, "unauthenticated", "Sign in to continue.");
      return new Response(JSON.stringify(refused.body), {
        status: refused.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    const savedWindow = /^POST \/api\/v1\/questions\/([^/]+)\/window$/.exec(route);
    const queryWindow = route === "POST /api/v1/queries/window";
    if ((savedWindow || queryWindow) && this.person === null) {
      const refused = refuse(401, "unauthenticated", "Sign in to continue.");
      return new Response(JSON.stringify(refused.body), {
        status: refused.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (savedWindow || queryWindow) {
      this.windowCalls.push({ path: url.pathname, body });
      const run = runOf(queryWindow ? (body?.query as Query | undefined) : null, {
        questionId: savedWindow?.[1] ?? null,
        parameters: body?.parameters as ParameterValues | undefined,
      });
      // As the server: a window is refused what running its question is refused, at another
      // revision than the question's (out of date), and, for SQL, without the columns a run of
      // the same statement under the same values sealed, or else those its saved question keeps.
      const answer = async () => {
        const refused = this.refusal(run);
        if (refused) {
          const { code, message } = (
            refused.body as { error: { code: ErrorCode; message: string } }
          ).error;
          throw new NoviError(code, message);
        }
        const saved = run.questionId === null ? undefined : this.questions.get(run.questionId);
        if (saved && body?.revision !== saved.revision) {
          throw new NoviError(
            "conflict",
            "This question changed since you opened it. Refresh the table to read it as it is now.",
            { details: { reading: "expired" } },
          );
        }
        const sql = run.sql ?? (saved?.query.type === "native" ? saved.query : null);
        if (sql !== null && body?.columns !== sealedColumnsOf(sql, run.parameters)) {
          const kept = saved !== undefined && saved.resultColumns.length > 0;
          if (!kept) {
            throw new NoviError(
              "invalid-request",
              "Run this SQL once before its table reads on, so Novi knows its columns.",
            );
          }
        }
        if (this.windows === null) {
          throw new NoviError("unsupported", "This data source's engine cannot read a table on.");
        }
        return readOf(this.windows, windowAsk(body), signal);
      };
      return windowStream(answer, signal, this.heartbeats);
    }
    if (savedRun || adHoc) {
      const sent = adHoc ? runRoutes.adHoc.body?.safeParse(body) : undefined;
      if (sent && !sent.success) {
        const refused = refuse(400, "invalid-request", "The run is not one the server reads.");
        return new Response(JSON.stringify(refused.body), {
          status: refused.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      const run = runOf(adHoc ? (body?.query as Query | undefined) : null, {
        questionId: savedRun?.[1] ?? null,
        ...(sent?.data.draftOf === undefined ? {} : { draftOf: sent.data.draftOf }),
        fresh: body?.fresh === true,
        parameters: body?.parameters as ParameterValues | undefined,
      });
      this.runs.push(run);
      const refused = this.refusal(run);
      if (refused) {
        return new Response(JSON.stringify(refused.body), {
          status: refused.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      const events = (): RunEvent[] => {
        const answered = this.answer(run);
        if ("code" in answered) return [{ type: "error", error: answered }];
        // A saved question's answer says which revision of it ran, as the server's does.
        const saved = run.questionId === null ? undefined : this.questions.get(run.questionId);
        // As the server: a run of a SQL question as saved, with no values, stores its columns.
        if (
          saved?.query.type === "native" &&
          Object.keys(run.parameters ?? {}).length === 0 &&
          JSON.stringify(saved.resultColumns) !== JSON.stringify(answered.columns)
        ) {
          this.questions.set(saved.id, { ...saved, resultColumns: answered.columns });
        }
        // As the server: an answer of SQL the limit cut carries its columns, sealed.
        const sql = run.sql ?? (saved?.query.type === "native" ? saved.query : null);
        const result =
          sql !== null && answered.truncated
            ? { ...answered, sealedColumns: sealedColumnsOf(sql, run.parameters) }
            : answered;
        return [{ type: "result", result, ...(saved ? { revision: saved.revision } : {}) }];
      };
      return stream(events, this.runsGate, signal, [
        { type: "started", runId: `run-${this.runs.length}` },
        ...this.heartbeats,
      ]);
    }
    if (download) {
      this.downloads.push({ path: url.pathname, body });
      // As the server: a saved question's download names the revision shown, refused once it
      // has changed.
      const of = /^\/api\/v1\/questions\/([^/]+)\/download$/.exec(url.pathname);
      const current = of?.[1] ? this.questions.get(of[1]) : undefined;
      if (current && body?.revision !== current.revision) {
        const refused = refuse(
          409,
          "conflict",
          "This question changed since you opened it. Reload it to download what it is now.",
        );
        return new Response(JSON.stringify(refused.body), {
          status: refused.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      // As the server: a file of SQL in the order on screen reads the columns its run sealed, or
      // those its saved question keeps.
      const query = body?.query as Query | undefined;
      const sql =
        query?.type === "native" ? query : current?.query.type === "native" ? current.query : null;
      if (
        body?.sort !== undefined &&
        sql !== null &&
        body.columns !== sealedColumnsOf(sql, body.parameters as ParameterValues | undefined) &&
        !(current !== undefined && current.resultColumns.length > 0)
      ) {
        const refused = refuse(
          400,
          "invalid-request",
          "Run this SQL once before its table reads on, so Novi knows its columns.",
        );
        return new Response(JSON.stringify(refused.body), {
          status: refused.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      // As the server lists a table that reads on: every row its windows read, in the order asked.
      const lines = this.windows
        ?.file(viewSortSchema.array().parse(body?.sort ?? []))
        .split("\r\n");
      const name = `${current?.name ?? "Query"}.${body?.format}`;
      return this.files.answer(name, this.person, signal, lines);
    }
    return this.wire.fetch(input, init);
  });

  /** The tables of the data source and of the others. */
  private everyTable(): TableMetadata[] {
    return [...this.tables, ...this.others.flatMap((other) => other.tables)];
  }

  /**
   * What the server knows of a query on `tables`. Of each saved question it
   * knows whether it is combined as the server does: the questions it is
   * built on first, each resolved on every table there is, then planned.
   */
  private known(tables: readonly TableMetadata[]): QuestionMetadata {
    const listed = [this.datasource, ...this.others.map((other) => other.source)];
    const infos: Record<string, QuestionInfo> = {};
    const planned = new Map<string, PlanQuestion>();
    const visit = (id: string) => {
      const saved = this.questions.get(id);
      if (!saved || planned.has(id)) return;
      const { name, datasourceId, resultColumns: columns, query } = saved;
      infos[id] = { name, columns, datasourceId };
      planned.set(id, { datasourceId, name, resolved: null });
      if (query.type === "native") return;
      for (const input of requiredMetadata(query).questions) visit(input);
      const own = listed.find((source) => source.id === datasourceId);
      const { provider } = questionMetadata(own, this.everyTable(), infos, listed, this.functions);
      const resolved = resolve(query, provider);
      planned.set(id, { datasourceId, name, resolved });
      const combined = isCombined({ datasourceId, root: resolved, questions: planned });
      infos[id] = { name, columns, datasourceId, combined };
    };
    for (const id of this.questions.keys()) visit(id);
    return questionMetadata(this.datasource, tables, infos, listed, this.functions);
  }

  /**
   * Why the server would refuse a run before it starts: a question it does
   * not know, data the person may not run this way (`view` for a question as
   * saved, `query` for one the page composed), or a query that does not
   * resolve, a function the engine lacks among its reasons.
   */
  private refusal(run: QuestionRunCall, version?: Question): Answer | null {
    const saved =
      version ?? (run.questionId === null ? undefined : this.questions.get(run.questionId));
    if (run.questionId !== null && !saved) {
      return refuse(
        404,
        "not-found",
        "There is no such question, or you do not have access to it.",
      );
    }
    const sent = saved?.query ?? run.query ?? run.sql;
    if (sent === null || sent === undefined) {
      return refuse(400, "invalid-request", "The run names no query.");
    }
    // Read as the server reads a stored or sent query: by the contract, which reads one that
    // names no language as `sql`.
    const query = querySchema.parse(sent);
    if (query.type === "native") return this.nativeRefusal(query, run.parameters ?? {}, !!saved);
    // As the server judges it: every table it reads, of its data source and of the others it joins.
    const known = this.known(
      this.everyTable().filter((table) => table.active && table.access.level !== "none"),
    );
    const reads = requiredMetadata(query, known.provider);
    const levels = [
      ...reads.tables.map((ref) => known.table(ref)?.access.level ?? "none"),
      ...reads.sources.flatMap(({ datasourceId, tables }) =>
        tables.map(
          (ref) =>
            this.others
              .find((other) => other.source.id === datasourceId)
              ?.tables.find((table) => table.schema === ref.schema && table.name === ref.table)
              ?.access.level ?? "none",
        ),
      ),
    ];
    for (const level of levels) {
      const enough = saved ? level !== "none" : level === "query";
      if (enough) continue;
      return refuse(
        403,
        "forbidden",
        level === "view"
          ? NOT_YOURS_TO_BUILD
          : "You do not have access to the data this reads. Ask an administrator for access.",
      );
    }
    // As the server: before what the query's own parts are found to be.
    for (const id of reads.questions) {
      const read = this.questions.get(id);
      if (read?.query.type !== "native" || read.resultColumns.length > 0) continue;
      const lacking = needsIn(read.query).needs?.find((need) => !need.hasDefault);
      return refuse(
        400,
        "invalid-query",
        lacking
          ? `This is built on “${read.name}”, whose variable “${lacking.label}” needs a default. Give it one and run it, then try again: its columns are read once it has run with that.`
          : `This is built on “${read.name}”, which is written in SQL and has not been run since its SQL changed. Run it, then try again.`,
        { questionId: id, columnsUnknown: true },
      );
    }
    const diagnostics = resolve(query, known.provider, known.calls).diagnostics;
    if (hasErrors(diagnostics)) {
      return refuse(
        400,
        "invalid-query",
        diagnostics.find((each) => each.severity === "error")?.message ?? "The query is not valid.",
        { diagnostics: diagnostics as unknown as Record<string, unknown>[] },
      );
    }
    return null;
  }

  /** Why the server would refuse to save a query: as a run of it, but that a variable may lack a value. */
  private saveRefusal(query: Query): Answer | null {
    return query.type === "native"
      ? this.nativeRefusal(query, null, false)
      : this.refusal(runOf(query));
  }

  /**
   * Why the server would refuse SQL before it runs, in its words: SQL the
   * person may not write (or, saved, may not read), a tag the text uses
   * and the query does not declare, a value sent for a tag it lacks, a
   * required tag without a value, a value tag outside an optional clause
   * without one, a language the source does not take, a field filter in a
   * language without SQL, and text that holds more than one statement.
   * Without `values` it is not run, and none is missing.
   */
  private nativeRefusal(
    query: NativeQuery,
    values: ParameterValues | null,
    saved: boolean,
  ): Answer | null {
    const access = this.datasource.access;
    if (
      saved
        ? access.sourceLevel === "none"
        : !(access.sourceLevel === "query" && access.canWriteNative)
    ) {
      return refuse(
        403,
        "forbidden",
        saved
          ? "This reads a question written in SQL, which needs access to the whole data source. Ask an administrator for access."
          : access.sourceLevel === "query"
            ? "You may build questions on this data source, but not write SQL on it or build on questions written in SQL."
            : "SQL needs access to the whole data source, and permission to write SQL on it. Ask an administrator for access.",
      );
    }
    // In the language it names (`sql` where it was saved naming none, as the contract reads it);
    // one the source does not take is refused.
    const languages = this.datasource.languages ?? [];
    const language = languages.find((each) => each.id === query.language);
    if (!language) {
      return refuse(
        400,
        "invalid-query",
        `This data source does not take questions written in “${query.language}”. Write it in one its engine takes.`,
      );
    }
    const syntax = language.syntax;
    const unknown = Object.keys(values ?? {}).find(
      (name) => !query.tags.some((tag) => tag.name === name),
    );
    if (unknown !== undefined) {
      return refuse(400, "invalid-request", `This query has no parameter named "${unknown}".`);
    }
    const tagValue = (name: string) => {
      const tag = query.tags.find((each) => each.name === name);
      return values && Object.hasOwn(values, name) ? values[name] : tag?.default;
    };
    const lacks = (name: string) => values !== null && !hasValue(tagValue(name));
    const missing = query.tags.find((tag) => tag.required && lacks(tag.name));
    if (missing) {
      return refuse(
        400,
        "invalid-request",
        `${missing.displayName ?? missing.name} needs a value.`,
        {
          tag: missing.name,
        },
      );
    }
    const found = templateTags(query.text, syntax);
    const problems = [...found.diagnostics];
    for (const use of found.uses) {
      const tag = query.tags.find((each) => each.name === use.name);
      if (!tag) {
        problems.push({
          path: `tags.${use.name}`,
          code: "invalid-parameter",
          message: `The query uses {{${use.name}}}, which is not one of its tags.`,
          severity: "error",
        });
      } else if (!language.syntax.tagKinds.includes(tag.kind)) {
        // As the server: what the language's text may hold is its declaration.
        problems.push({
          path: `tags.${use.name}`,
          code: "invalid-parameter",
          message:
            tag.kind === "field-filter"
              ? `${tag.displayName ?? tag.name} is a field filter, which ${language.displayName} does not take. Make it a value.`
              : `${tag.displayName ?? tag.name} is a value, which ${language.displayName} does not take.`,
          severity: "error",
        });
      } else if (!use.optional && tag.kind === "value" && lacks(tag.name)) {
        problems.push({
          path: `tags.${use.name}`,
          code: "invalid-parameter",
          message: `${tag.displayName ?? tag.name} needs a value.`,
          severity: "error",
        });
      }
    }
    const first = problems[0];
    if (first) {
      return refuse(400, "invalid-query", first.message, {
        diagnostics: problems as unknown as Record<string, unknown>[],
      });
    }
    if (extraStatement(lex(query.text, syntax).tokens) !== undefined) {
      return refuse(
        400,
        "invalid-query",
        "Run one statement at a time: this text holds more than one. Remove the extra statements, or the semicolon between them.",
      );
    }
    return null;
  }

  private route(call: Call): Answer {
    const route = `${call.method} ${call.path}`;
    const body = call.body ?? {};
    if (route === "GET /api/v1/auth/status") {
      return ok({
        setupRequired: false,
        signedIn: this.person !== null,
        siteName: "Novi",
        methods: [{ id: "password", name: "Email and password", shape: "credentials" }],
      });
    }
    if (route === "POST /api/v1/auth/sign-in") {
      const person = this.people.find((each) => each.user.email === body.email);
      if (!person || body.password !== PASSWORD) {
        return refuse(401, "invalid-credentials", "That email and password do not match.");
      }
      this.person = person;
      return ok(person);
    }
    if (
      route === "POST /api/v1/auth/sign-out" ||
      route === "POST /api/v1/auth/sign-out-everywhere"
    ) {
      this.person = null;
      return ok({ ok: true });
    }
    if (this.person === null) return refuse(401, "unauthenticated", "Sign in to continue.");
    const history = /^GET \/api\/v1\/history\/question\/([^/]+)(?:\/(\d+))?$/.exec(route);
    if (history?.[1])
      return this.history(call, history[1], history[2] ? Number(history[2]) : undefined, false);
    const restore = /^POST \/api\/v1\/questions\/([^/]+)\/restore-version$/.exec(route);
    if (restore?.[1]) return this.history(call, restore[1], Number(body.version), true);
    if (route === "GET /api/v1/me") return ok(this.person);
    if (route === "GET /api/v1/question-data") return ok({ any: true });
    if (route === "GET /api/v1/datasources") {
      return ok({ datasources: [this.datasource, ...this.others.map((other) => other.source)] });
    }
    const other = this.others.find((each) =>
      call.path.startsWith(`/api/v1/datasources/${each.source.id}/`),
    );
    if (route === `GET /api/v1/datasources/${DATASOURCE}/table-list`) {
      return tableListAnswer(this.tables, call, {
        emptyFirst: this.tablesEmptyFirst,
        sizes: this.tableParts,
      });
    }
    if (route === `POST /api/v1/datasources/${DATASOURCE}/tables/fields`) {
      return tableFieldsAnswer(this.tables, call.body);
    }
    if (other && route === `GET /api/v1/datasources/${other.source.id}/table-list`) {
      return tableListAnswer(other.tables, call);
    }
    if (other && route === `POST /api/v1/datasources/${other.source.id}/tables/fields`) {
      return tableFieldsAnswer(other.tables, call.body);
    }
    if (other && route === `GET /api/v1/datasources/${other.source.id}/questions`) {
      const part = partOf([], call.query, listScope(call.path, call.query));
      return part
        ? ok({ questions: part.items, nextCursor: part.nextCursor })
        : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
    }
    if (route === `GET /api/v1/datasources/${DATASOURCE}/questions`) {
      return savedListAnswer(this.datasource, this.tables, this.questions, call, this.collections, {
        emptyFirst: this.savedEmptyFirst,
      });
    }
    if (route === "GET /api/v1/settings") {
      return ok(
        settingsForEveryone({
          ...this.settings,
          revision: 0,
          limits: { ...LIMITS, downloadRows: this.files.limit },
        }),
      );
    }
    const ended = /^GET \/api\/v1\/downloads\/([^/]+)$/.exec(route)?.[1];
    if (ended !== undefined) return this.files.outcome(ended, this.person);
    if (route === "GET /api/v1/recents") return ok({ items: [] });
    if (route === "GET /api/v1/search") {
      // The dashboards it holds, in parts as the server gives them: a cursor it never gave is refused.
      const words = call.query?.get("q")?.toLowerCase() ?? "";
      const type = call.query?.get("type");
      const found = this.dashboards.filter(
        (item) =>
          (type === null || type === undefined || type === item.type) &&
          item.name.toLowerCase().includes(words),
      );
      const part = partOf(found, call.query);
      return part
        ? ok(part)
        : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
    }
    if (route === "GET /api/v1/search/tables") {
      return tableSearchAnswer(
        this.person?.user.id ?? "",
        [{ source: this.datasource, tables: this.tables }, ...this.others],
        call,
        { emptyFirst: this.tablesEmptyFirst },
      );
    }
    if (route === "GET /api/v1/collections") {
      return ok({
        collections: this.collections,
        canAddShared: this.collections.some((node) => node.canEdit && !node.personalOwnerId),
      });
    }
    const values = /^GET \/api\/v1\/fields\/([^/]+)\/values$/.exec(route);
    if (values?.[1]) {
      const list = this.fieldValues.get(values[1]);
      if (!list) return refuse(404, "not-found", "No values for that field.");
      const search = call.query?.get("search")?.toLowerCase() ?? "";
      return ok({
        ...list,
        values: list.values.filter((entry) => String(entry.value).toLowerCase().includes(search)),
      });
    }
    if (route === "POST /api/v1/queries/sql") {
      const access = this.datasource.access;
      if (!(access.sourceLevel === "query" && access.canWriteNative)) {
        return refuse(
          403,
          "forbidden",
          "Seeing a question's SQL needs permission to write SQL on its data source. Ask an administrator for it.",
        );
      }
      return ok(this.statement(body.query as StructuredQuery));
    }
    // As the server's contracts: a change takes only what it names, and refuses anything else.
    const known =
      route === "POST /api/v1/questions"
        ? [
            "name",
            "description",
            "collectionId",
            "dashboardId",
            "query",
            "visualization",
            "draftId",
            "copyOf",
          ]
        : /^PATCH \/api\/v1\/questions\/[^/]+$/.test(route)
          ? ["revision", "name", "description", "query", "visualization", "draftId"]
          : null;
    const unknown =
      known === null ? undefined : Object.keys(body).find((key) => !known.includes(key));
    if (unknown !== undefined) {
      return refuse(
        400,
        "invalid-request",
        `The request is not valid: unknown field "${unknown}".`,
      );
    }
    if (known !== null && body.draftId !== undefined && !idSchema.safeParse(body.draftId).success) {
      return refuse(400, "invalid-request", "The request is not valid: draftId (body).");
    }
    if (known !== null && body.query !== undefined) {
      const { error } = queryInputSchema.safeParse(body.query);
      if (error) {
        const { code, message, details } = invalidRequest(error, "body.query");
        return refuse(400, code, message, details);
      }
    }
    if (known !== null && body.copyOf !== undefined) {
      const { error } = copyOfSchema.safeParse(body.copyOf);
      if (error) {
        const { code, message, details } = invalidRequest(error, "body.copyOf");
        return refuse(400, code, message, details);
      }
    }
    if (route === "POST /api/v1/questions") return this.create(body);
    const dependents = /^GET \/api\/v1\/questions\/([^/]+)\/dependents$/.exec(route);
    if (dependents?.[1]) {
      // As the server: told only to someone who may put it in the trash or change its query.
      const found = this.questions.get(dependents[1]);
      if (!found) {
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      }
      if (!found.actions.trash && !found.canEditQuery) {
        return refuse(
          403,
          "forbidden",
          "Only someone who may put this question in the trash or change its query is told what is built on it.",
        );
      }
      return ok({ count: this.dependents.get(found.id) ?? 0 });
    }
    const get = /^GET \/api\/v1\/questions\/([^/]+)$/.exec(route);
    if (get?.[1]) return this.readQuestion(get[1]);
    if (route === "POST /api/v1/questions/read") {
      const parsed = questionRoutes.read.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
      return ok({
        questions: parsed.data.ids.map((id) => {
          const answer = this.readQuestion(id);
          return answer.status === 200
            ? { question: answer.body }
            : { id, ...(answer.body as Record<string, unknown>) };
        }),
      });
    }
    const update = /^PATCH \/api\/v1\/questions\/([^/]+)$/.exec(route);
    if (update?.[1]) {
      this.updates.push(body);
      const found = this.questions.get(update[1]);
      if (!found)
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      // As the server decides: a new query as a run of it would be, then whether the person may
      // change the question, then the revision.
      const queryChanged =
        body.query !== undefined && JSON.stringify(body.query) !== JSON.stringify(found.query);
      if (queryChanged) {
        if (!found.canEditQuery) return refuse(403, "forbidden", NOT_YOURS_TO_BUILD);
        const refused = this.saveRefusal(body.query as Query);
        if (refused) return refused;
      }
      const action =
        body.query !== undefined || body.visualization !== undefined ? "edit" : "rename";
      if (!found.actions[action]) return this.mayNotChange(found);
      if (body.revision !== found.revision) {
        return refuse(409, "conflict", "Someone saved this question after you read it.");
      }
      // The agent's draft it names is finished, not kept on the question.
      const { revision: _revision, draftId: _draftId, ...changes } = body;
      const next = { ...found, ...changes, revision: found.revision + 1 } as Question;
      this.past.set(next.id, [found, ...(this.past.get(next.id) ?? [])]);
      this.questions.set(next.id, next);
      return ok(told(next));
    }
    const preview = /^GET \/api\/v1\/questions\/([^/]+)\/move-preview$/.exec(route);
    if (preview?.[1]) return this.previewMove(preview[1], call.query?.get("to") ?? "");
    const move = /^POST \/api\/v1\/questions\/([^/]+)\/move$/.exec(route);
    if (move?.[1]) {
      const found = this.questions.get(move[1]);
      if (!found)
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      if (!found.actions.move) return this.mayNotChange(found);
      if (body.revision !== found.revision) {
        return refuse(409, "conflict", "Someone changed this question since you opened it.");
      }
      const where = this.mayAddTo(String(body.collectionId));
      if (where) return where;
      // As the server: into the person's own items only what they made, or what is theirs already.
      const ownerOf = (collectionId: string | null) =>
        this.collections.find((node) => node.id === collectionId)?.personalOwnerId ?? null;
      const me = this.person?.user.id ?? null;
      if (
        me !== null &&
        ownerOf(String(body.collectionId)) === me &&
        !this.person?.isAdmin &&
        ownerOf(found.collectionId) !== me &&
        found.createdBy?.id !== me
      ) {
        return refuse(
          403,
          "forbidden",
          "Only the person who made it or an administrator can make this private.",
        );
      }
      const next = {
        ...found,
        collectionId: String(body.collectionId),
        revision: found.revision + 1,
        // As the server: who can open it is who can open where it now is.
        audience:
          this.collections.find((each) => each.id === body.collectionId)?.audience ??
          found.audience,
      };
      this.questions.set(next.id, next);
      return ok(next);
    }
    const restored = /^POST \/api\/v1\/questions\/([^/]+)\/restore$/.exec(route);
    if (restored?.[1]) {
      const found = this.questions.get(restored[1]);
      if (!found)
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      if (body.revision !== found.revision) {
        return refuse(409, "conflict", "Someone changed this question since you opened it.");
      }
      if (!found.actions.restore) return this.mayNotChange(found);
      const next: Question = {
        ...found,
        archived: false,
        revision: found.revision + 1,
        actions: {
          rename: true,
          edit: true,
          move: true,
          trash: true,
          restore: false,
          delete: false,
        },
      };
      this.questions.set(found.id, next);
      return ok(next);
    }
    const trash = /^POST \/api\/v1\/questions\/([^/]+)\/trash$/.exec(route);
    if (trash?.[1]) {
      const found = this.questions.get(trash[1]);
      if (!found)
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      if (!found.actions.trash) return this.mayNotChange(found);
      if (body.revision !== found.revision) {
        return refuse(409, "conflict", "Someone changed this question since you opened it.");
      }
      const next: Question = {
        ...found,
        archived: true,
        revision: found.revision + 1,
        actions: {
          rename: false,
          edit: false,
          move: false,
          trash: false,
          restore: true,
          delete: true,
        },
      };
      this.questions.set(found.id, next);
      return ok(next);
    }
    const collection = /^GET \/api\/v1\/collections\/([^/]+)$/.exec(route);
    if (collection?.[1]) {
      const node = this.collections.find((each) => each.id === collection[1]);
      if (!node)
        return refuse(
          404,
          "not-found",
          "There is no such collection, or you do not have access to it.",
        );
      return ok({
        id: node.id,
        name: node.name,
        description: null,
        parentId: node.parentId,
        personalOwnerId: node.personalOwnerId,
        path: [],
        archived: false,
        revision: 1,
        actions: {
          rename: node.canEdit && node.personalOwnerId === null,
          edit: node.canEdit,
          move: node.canEdit && node.personalOwnerId === null,
          trash: node.canEdit && node.personalOwnerId === null,
          restore: false,
          delete: false,
        },
        audience: node.audience,
      });
    }
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  /**
   * Whether the person may build a question on a saved one, as the server
   * decides it: `query` on every table it reads, and SQL on the source for
   * one in SQL.
   */
  /**
   * Why the person may not change a question, in the server's words: one
   * that belongs to a dashboard is changed there; otherwise they may see it
   * but not change it.
   */
  /**
   * A move's account, as the server gives it: the move's own decision, run
   * and undone, in its own words; who can open the destination where the
   * person may see it, and who of them can see the data (`dataSeen`); and
   * whose own items it is in, where someone else's.
   */
  private previewMove(id: string, to: string): Answer {
    const found = this.questions.get(id);
    if (!found) {
      return refuse(
        404,
        "not-found",
        "There is no such question, or you do not have access to it.",
      );
    }
    const kept = new Map(this.questions);
    const decided = this.route({
      method: "POST",
      path: `/api/v1/questions/${id}/move`,
      body: { revision: found.revision, collectionId: to },
    });
    this.questions = kept;
    const node = this.collections.find((each) => each.id === to);
    const me = this.person?.user.id;
    const ownerId = this.collections.find(
      (each) => each.id === found.collectionId,
    )?.personalOwnerId;
    const owner =
      ownerId && ownerId !== me ? this.people.find((each) => each.user.id === ownerId) : undefined;
    return ok({
      allowed: decided.status === 200,
      refusal: decided.status === 200 ? null : messageOf(decided),
      destination: {
        id: to,
        theirOwn: node?.personalOwnerId === me,
        audience: node ? node.audience : null,
      },
      data: node ? (this.dataSeen.get(to) ?? null) : null,
      owner: owner
        ? {
            id: owner.user.id,
            name: owner.user.name,
            canOpen: this.opens(owner.user.id, to),
          }
        : null,
      questions: [],
    });
  }

  private mayNotChange(question: Question): Answer {
    return question.dashboardId !== null
      ? refuse(
          400,
          "invalid-request",
          "This question belongs to a dashboard and is saved with it. Change it, or remove its card, on the dashboard.",
        )
      : refuse(
          403,
          "forbidden",
          "You can see this question but not change it. Ask an administrator for edit access.",
        );
  }

  /** Why the person may not put a question in a collection, as the server says it; null when they may. */
  private mayAddTo(collectionId: string): Answer | null {
    const node = this.collections.find((each) => each.id === collectionId);
    if (!node) {
      return refuse(
        404,
        "not-found",
        "There is no such collection, or you do not have access to it.",
      );
    }
    if (!node.canEdit) {
      return refuse(
        403,
        "forbidden",
        "You can see this collection but not change it. Ask an administrator for edit access.",
      );
    }
    return null;
  }

  /** One question, read alone or with others. */
  private readQuestion(id: string): Answer {
    const found = this.questions.get(id);
    if (found?.query.type === "structured") {
      const denied = this.refusal(runOf(null, { questionId: found.id }));
      if (denied?.status === 403) return denied;
    }
    return found
      ? ok(told(found))
      : refuse(404, "not-found", "There is no such question, or you do not have access to it.");
  }

  /** A new question, where the body puts it, at revision 1. */
  private create(body: Record<string, unknown>): Answer {
    this.created.push(body);
    const where = this.mayAddTo(String(body.collectionId));
    if (where) return where;
    const query = body.query as Query;
    const refused = this.saveRefusal(query);
    if (refused) return refused;
    // As the server: a built question's columns are stored with it, for questions built on it;
    // a SQL question's once a run of it as saved, with no values, has answered.
    const known = this.known(this.everyTable());
    const question: Question = {
      ...savedQuestion(newQuestionId(), String(body.name), query),
      resultColumns:
        query.type === "structured" ? outputColumns(resolve(query, known.provider)) : [],
      description: typeof body.description === "string" ? body.description : null,
      collectionId: typeof body.collectionId === "string" ? body.collectionId : null,
      dashboardId: typeof body.dashboardId === "string" ? body.dashboardId : null,
      visualization: (body.visualization as Question["visualization"] | undefined) ?? {
        type: "auto",
        settings: {},
      },
    };
    this.questions.set(question.id, question);
    return ok(told(question));
  }
}

/** Where to open the app: an address, or one made from the tab's store (to name a kept draft). */
export type Opening = string | ((keep: KeptWork) => string);

/** `path` with `draft` kept in the tab and named in its address, as the page names its drafts. */
export const withDraft =
  (path: string, draft: QuestionDraft) =>
  (keep: KeptWork): string =>
    `${path}?q=${draftAddress(keep, draft)}`;

/**
 * Opens the app at `path` over `api`. Given several, they are the tab's
 * history, open at `index` (the last by default; the memory history
 * reads 0 as the last too), as a browser keeps it across a reload. An address made from the tab's store is made as the
 * person signed in, so it names a draft of their session.
 */
export function openQuestion(
  api: FakeQuestionApi,
  path: Opening | Opening[],
  /** `reload` keeps what the tab's session storage holds, as a reload of the page does. */
  options: { reload?: boolean; index?: number } = {},
) {
  vi.stubGlobal("fetch", api.fetch);
  if (!options.reload) sessionStorage.clear();
  const keep = new KeptWork();
  if (api.person) keep.claim(api.person.user.id);
  const entries = (Array.isArray(path) ? path : [path]).map((each) =>
    typeof each === "string" ? each : each(keep),
  );
  const app = createNoviApp({
    history: createMemoryHistory({
      initialEntries: entries,
      initialIndex: options.index ?? entries.length - 1,
    }),
    retry: false,
    visualizations: registry,
    functions: api.functions,
  });
  onTestFinished(() => app.close());
  const view = render(<NoviApp app={app} />);
  const router = app.router();
  const queryClient = app.queryClient();
  return { ...view, app, router, queryClient };
}
