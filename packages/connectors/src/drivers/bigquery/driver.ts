import {
  type FormChoices,
  type FormSpec,
  type FormValue,
  NoviError,
  type ParamKind,
  type SessionNeeds,
} from "@novi/core";
import { ByteMeter, droppedRow } from "../../batch-bytes.ts";
import { integerSetting, secretSetting, textSetting } from "../../config.ts";
import { invalidSetting, messageOf, notReadOnly, unavailable } from "../../errors.ts";
import { NO_ROOM, TOO_LONG } from "../../lines.ts";
import { ResourcePool } from "../../pool.ts";
import type { RunRoom } from "../../room.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  cutBy,
  RunControl,
  runLabel,
  unconfirmed,
  untilStopped,
  waitedOut,
} from "../../run-control.ts";
import { leadingKeyword } from "../../sql-lexer.ts";
import { checkStatement } from "../../statement-gate.ts";
import {
  type ConnectContext,
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunColumn,
  type RunEnd,
  type RunHandle,
  type RunOptions,
  type RunRead,
  type RunRequest,
  type SqlParam,
  type StopOutcome,
} from "../../types.ts";
import { readServiceAccount, type ServiceAccount } from "./auth.ts";
import { type FailureContext, ServiceError, sourceFailure, statementFailure } from "./failures.ts";
import { API_HOST, isApiHost } from "./hosts.ts";
import { countOf, type JsonObject, listOf, objectOf, textOf, UnreadableAnswer } from "./json.ts";
import {
  type ApiRequest,
  CATALOG_SOCKETS,
  closedError,
  pathOf,
  pause,
  Rest,
  startedNothing,
} from "./rest.ts";
import { PageReader } from "./rows.ts";
import { type Dataset, datasetOf, readTable, schemaName } from "./tables.ts";
import { baseTypeOf, type Field, queryParameters, readFields, readRow } from "./types.ts";

/**
 * Google BigQuery over its REST API (v2), with no client library, signed in
 * as a service account by its key. Each run is one job (`jobs.query`), its
 * values typed parameters, its rows pages of JSON read as they arrive.
 *
 * A statement that takes longer than a moment is followed by asking for its
 * results again and again, each time for an answer at once, so a run that
 * waits holds no connection open. Its token only reads, so BigQuery itself
 * refuses a statement that writes; it is billed at most what the form
 * allows, ends at the run's time limit, and is stopped by name
 * (`jobs.cancel`), which BigQuery then says it has.
 */

const ROWS_PER_BATCH = 2000;
/** How long BigQuery may keep the first request open for a statement that ends soon, in milliseconds. */
const FIRST_ANSWER_MS = 1000;
/** The waits between asking whether a statement ended: the first, and the longest they grow to. */
const FIRST_POLL_MS = 250;
const LONGEST_POLL_MS = 3000;
/** The JSON around each value of a row (`{"v":""},`), which no limit on values counts. */
const CELL_BYTES = 12;
/** How long closing waits for the statements it stopped, in milliseconds. */
const CLOSE_MS = 5000;
/** Tables described before they are handed over. */
const TABLES_PER_PAGE = 48;
/** Names asked for at once in a listing: the most the reference says a page holds is by size. */
const NAMES_PER_PAGE = "1000";
/** The time limit of the statement that tests a connection, in milliseconds. */
const TEST_LIMIT_MS = 30_000;
const GIGABYTE = 2 ** 30;

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "key",
          kind: "secret",
          multiline: true,
          label: "Service account key (JSON)",
          required: true,
        },
        {
          key: "project",
          kind: "text",
          label: "Project to run and bill in",
          placeholder: "The key's own project",
        },
        {
          key: "maxGigabytes",
          kind: "number",
          label: "Most one statement may read (GB)",
          min: 1,
          max: 1_000_000,
          integer: true,
          default: 100,
        },
      ],
    },
    {
      controls: [
        {
          key: "projects",
          kind: "text",
          multiline: true,
          label: "Other projects to read, one a line",
          placeholder: "bigquery-public-data",
          advanced: true,
        },
        {
          key: "dataset",
          kind: "text",
          label: "Dataset of tables named without one",
          placeholder: "sales",
          advanced: true,
        },
        {
          key: "location",
          kind: "text",
          label: "Location",
          placeholder: "EU",
          advanced: true,
        },
        {
          key: "endpoint",
          kind: "text",
          label: "API host",
          default: API_HOST,
          advanced: true,
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 50,
          integer: true,
          default: 5,
          advanced: true,
        },
      ],
    },
  ],
};

interface Settings {
  account: ServiceAccount;
  /** The project statements run in and are billed to. */
  project: string;
  /** Projects whose datasets are listed besides it. */
  others: readonly string[];
  /** Where a statement's table named without a dataset is; without one, such a name is refused. */
  dataset: Dataset | undefined;
  /** Where statements run; undefined lets BigQuery choose by the datasets a statement reads. */
  location: string | undefined;
  host: string;
  /** The most a statement may be billed for, in bytes. */
  mostBilled: number;
  size: number;
}

/**
 * Whether `text` is a location as BigQuery names them: a multi-region, a
 * region (`europe-west3`), or one of another cloud's (`aws-us-east-1`).
 */
const isLocation = (text: string): boolean =>
  /^(?:US|EU|(?:[a-z]{2,12}-){1,2}[a-z]{2,12}-?\d{1,2})$/i.test(text);

/** A project's id, which one made long ago may begin with its organization's domain (`example.com:shop`). */
function projectId(text: string, what: string): string {
  if (!/^(?:[a-z0-9.-]+:)?[a-z0-9-]{1,63}$/i.test(text)) {
    throw invalidSetting(
      `${what} "${text.slice(0, 80)}" is not a project's id. Use its id, such as my-shop-123456, not its name or number.`,
    );
  }
  return text;
}

function readSettings(config: FormValue): Settings {
  const key = secretSetting(config, "key");
  if (key === undefined) {
    throw invalidSetting("Paste the service account's key: the JSON file Google gave for it.");
  }
  const account = readServiceAccount(key);
  const project = textSetting(config, "project") ?? account.project;
  if (project === undefined) {
    throw invalidSetting("Enter the project to run in: this key does not say its own.");
  }
  const host = textSetting(config, "endpoint")?.toLowerCase() ?? API_HOST;
  // The account's token goes there with every request.
  if (!isApiHost(host)) {
    throw invalidSetting(
      `The API host must be one of BigQuery's: ${API_HOST}, a region's such as bigquery.europe-west3.rep.googleapis.com, or a Private Service Connect endpoint's such as bigquery-myendpoint.p.googleapis.com.`,
    );
  }
  const location = textSetting(config, "location");
  if (location !== undefined && !isLocation(location)) {
    throw invalidSetting(
      "The location must be one of BigQuery's, such as EU, US, or europe-west3.",
    );
  }
  const named = textSetting(config, "dataset");
  const dataset = named === undefined ? undefined : datasetOf(named, project);
  if (dataset !== undefined && !/^\w{1,1024}$/.test(dataset.dataset)) {
    throw invalidSetting(
      `"${dataset.dataset.slice(0, 80)}" is not a dataset's name, which holds letters, digits, and underscores.`,
    );
  }
  const others = (textSetting(config, "projects") ?? "")
    .split(/[\r\n,]/)
    .map((name) => name.trim())
    .filter((name) => name !== "" && name !== project)
    .map((name) => projectId(name, "The other project"));
  return {
    account,
    project: projectId(project, "The project"),
    others: [...new Set(others)],
    dataset:
      dataset === undefined
        ? undefined
        : { ...dataset, project: projectId(dataset.project, "The dataset's project") },
    location,
    host,
    mostBilled:
      integerSetting(config, "maxGigabytes", 100, {
        min: 1,
        max: 1_000_000,
        label: "The most one statement may read",
      }) * GIGABYTE,
    size: integerSetting(config, "maxConnections", 5, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
  };
}

export interface BigqueryDriverOptions {
  /**
   * For tests alone: every host is spoken to on this port without TLS, so a
   * stand-in answers for them. Nothing sent this way is private.
   */
  plainHttp?: { port: number };
}

/** Google BigQuery, over its REST API. */
export function bigqueryDriver(options: BigqueryDriverOptions = {}): Driver {
  const open = (config: FormValue, context: ConnectContext) =>
    new BigqueryConnection(readSettings(config), context, options);
  return {
    id: "bigquery",
    displayName: "Google BigQuery",
    form: FORM,
    schemaChoices: { list: "datasets", requires: ["key"] },
    async listChoices(config, context, { list, search, limit, signal, heldSecret }) {
      if (list !== "datasets") return { choices: [], more: 0 };
      const connection = open(config, context);
      try {
        return await connection.choices(search, limit, signal);
      } finally {
        for (const secret of connection.secrets) heldSecret(secret);
        await connection.close();
      }
    },
    // One service for every server of an installation. BigQuery's own limits
    // on what runs at once are the project's, and far above it.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // `jobs.cancel`, and then the job's own state, which says when it ended.
      cancellation: "confirmed",
      // Statements run with a token of the reading scope alone, whatever the
      // account may do.
      readOnly: "statement",
      binds: true,
      // The job's own time limit, and the most it may be billed for. A
      // result has no limit of its own on rows or bytes: its pages are asked for.
      limits: { time: true, rows: false, bytes: false, read: true },
      billsByRead: true,
      resumesListing: true,
    },
    async connect(config, context) {
      return open(config, context);
    },
  };
}

/** Statements that read, by their first word: a query may begin with what it reads (`FROM t |> …`). */
const READS = new Set(["SELECT", "WITH", "FROM"]);
/**
 * Words refused as a pipe operator (`FROM t |> …`): BigQuery's reference
 * names none by them, and one that came to be would write.
 */
const PIPED_WRITES = new Set(["INSERT", "CREATE", "EXPORT", "UPDATE", "DELETE", "MERGE"]);

/** A job, as every request about it names it. */
interface Job {
  project: string;
  id: string;
  location: string | undefined;
}

/** What one run holds, and how far it got. */
interface Lease {
  /** Ends the run's requests, but the one that starts its job. */
  readonly controller: AbortController;
  /** Settles once the request that starts the job was answered or failed, `job` then set where it is known. */
  asking: Promise<void> | null;
  job: Job | null;
  /** Whether nothing of the statement runs: it ended, it was refused, or it never began. */
  ended: boolean;
  /** The page being read. */
  page: PageReader | null;
  /** The time limit its job is given, in milliseconds, and when that is up, as epoch milliseconds. */
  readonly limitMs: number;
  deadline: number;
  lingering: RunOptions["lingering"];
  report: RunOptions["reportRead"];
  /** Whether the job's totals were reported. */
  reported: boolean;
  /** How the stop ended, once one was asked for. */
  stopped: Promise<StopOutcome> | null;
  slot: symbol | null;
}

/** The start of an answer with rows: what is around them, and the rows, where they have begun. */
interface Opened {
  around: JsonObject;
  page: PageReader | null;
}

class BigqueryConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #rest: Rest;
  readonly #leases = new Set<Lease>();
  /** Stops and totals still being asked for, which closing waits for. */
  readonly #tasks = new Set<Promise<unknown>>();
  /**
   * The statements there may be at once, each with a connection of its own:
   * a run takes one with its first room (`RunControl.leased`) before it
   * sends anything, so it never waits for a connection while it holds memory.
   */
  readonly #slots: ResourcePool<symbol>;
  #closed = false;

  constructor(settings: Settings, context: ConnectContext, options: BigqueryDriverOptions) {
    this.#settings = settings;
    this.#context = context;
    this.#rest = new Rest(
      {
        account: settings.account,
        host: settings.host,
        size: settings.size,
        port: options.plainHttp?.port ?? 443,
        plain: options.plainHttp !== undefined,
      },
      context,
    );
    this.#slots = new ResourcePool<symbol>(settings.size, {
      create: async () => Symbol("statement"),
      destroy: () => undefined,
    });
  }

  /** What must never be shown: the key, and the tokens it was exchanged for. */
  get secrets(): string[] {
    return this.#rest.secrets;
  }

  /** What the words of a refusal name, beside what the caller knows of the request. */
  #failure(known: Partial<FailureContext> = {}): FailureContext {
    return {
      project: this.#settings.project,
      mostBilled: this.#settings.mostBilled,
      secrets: this.#rest.secrets,
      ...known,
    };
  }

  /** What went wrong on the way, in words; a refusal is the caller's to word. */
  #onTheWay(error: unknown): NoviError {
    return (
      this.#rest.wayFailure(error) ??
      unavailable(`Novi could not use BigQuery: ${messageOf(error)}`, this.#rest.secrets)
    );
  }

  /** A request of Novi's own about the catalog, a refusal in words that name `project`. */
  async #own(
    request: Omit<ApiRequest, "method" | "scope" | "again">,
    project: string,
  ): Promise<JsonObject> {
    try {
      return await this.#rest.json("catalog", {
        method: "GET",
        scope: "read",
        again: "safe",
        ...request,
      });
    } catch (error) {
      if (request.signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
      if (error instanceof ServiceError) throw sourceFailure(error, this.#failure({ project }));
      throw this.#onTheWay(error);
    }
  }

  async test(): Promise<{ version: string }> {
    const { project, others, location } = this.#settings;
    connectionProperties(this.#context.session);
    // Signs in, and finds each project; a project with no dataset to read answers with none.
    for (const each of [project, ...others]) {
      await this.#own(
        { path: pathOf("projects", each, "datasets"), query: { maxResults: "1" } },
        each,
      );
    }
    // The account may run queries in the project. A statement that reads no table is not billed.
    let answer: JsonObject;
    try {
      answer = await this.#rest.json("catalog", {
        method: "POST",
        path: pathOf("projects", project, "queries"),
        scope: "read",
        again: "safe",
        body: {
          query: "SELECT 1 AS one",
          useLegacySql: false,
          timeoutMs: TEST_LIMIT_MS,
          jobTimeoutMs: String(TEST_LIMIT_MS),
          maximumBytesBilled: String(this.#settings.mostBilled),
          ...(location === undefined ? {} : { location }),
        },
      });
    } catch (error) {
      throw error instanceof ServiceError
        ? sourceFailure(error, this.#failure())
        : this.#onTheWay(error);
    }
    if (answer.jobComplete !== true) {
      throw unavailable(
        "BigQuery took the connection's test and did not finish it in half a minute: the project may have none of its capacity free. Try again.",
      );
    }
    const said = textOf(objectOf(answer.jobReference).location);
    const where = said !== undefined && isLocation(said) ? said : location;
    return { version: `Google BigQuery${where === undefined ? "" : ` in ${where}`}` };
  }

  /** The datasets whose names hold `search`, for the form. */
  async choices(search: string, limit: number, signal: AbortSignal): Promise<FormChoices> {
    const wanted = search.trim().toLowerCase();
    const names = (await this.#datasets(signal))
      .map((place) => schemaName(place, this.#settings.project))
      .filter((name) => name.toLowerCase().includes(wanted));
    return { choices: names.slice(0, limit), more: Math.max(0, names.length - limit) };
  }

  /** Every item of a listing, all its pages: `items` picks each page's. */
  async #everything<T>(
    path: string,
    items: (page: JsonObject) => T[],
    signal: AbortSignal | undefined,
    project: string,
  ): Promise<T[]> {
    const all: T[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.#own(
        { path, query: { maxResults: NAMES_PER_PAGE, pageToken }, signal },
        project,
      );
      // Said beside the names it could list: taken for all there are, the rest would be dropped.
      if (listOf(page.unreachable).length > 0) {
        throw unavailable(
          "BigQuery could not list the datasets of one of its locations just now. Try again in a moment.",
        );
      }
      for (const item of items(page)) all.push(item);
      pageToken = textOf(page.nextPageToken);
    } while (pageToken !== undefined);
    return all;
  }

  /** The datasets of every project read, in the order of their schemas' names. */
  async #datasets(signal: AbortSignal | undefined): Promise<Dataset[]> {
    const { project, others, location } = this.#settings;
    const found: Dataset[] = [];
    for (const each of [project, ...others]) {
      const listed = await this.#everything(
        pathOf("projects", each, "datasets"),
        (page) =>
          listOf(page.datasets).flatMap((entry): Dataset[] => {
            const { datasetReference, location: at } = objectOf(entry);
            const dataset = textOf(objectOf(datasetReference).datasetId);
            // A statement runs in one location and reads only what is kept there.
            const elsewhere =
              location !== undefined &&
              textOf(at) !== undefined &&
              textOf(at)?.toLowerCase() !== location.toLowerCase();
            return dataset === undefined || elsewhere ? [] : [{ project: each, dataset }];
          }),
        signal,
        each,
      );
      for (const place of listed) found.push(place);
    }
    return inOrder(found, (place) => schemaName(place, project));
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const { project } = this.#settings;
    const { after, signal, schemas } = options;
    const datasets =
      schemas === undefined
        ? await this.#datasets(signal)
        : inOrder(
            schemas.map((schema) => datasetOf(schema, project)),
            (place) => schemaName(place, project),
          );
    for (const place of datasets) {
      const schema = schemaName(place, project);
      const reached = after?.schema ?? "";
      if (schema < reached) continue;
      const names = await this.#tableNames(place, signal);
      const left = schema === reached ? names.filter((name) => name > (after?.name ?? "")) : names;
      for (let at = 0; at < left.length; at += TABLES_PER_PAGE) {
        const page = await eachOf(left.slice(at, at + TABLES_PER_PAGE), (name) =>
          this.#table(place, name, signal),
        );
        const tables = page.filter((table) => table !== undefined);
        if (tables.length > 0) yield tables;
      }
    }
  }

  /** The names of a dataset's tables, in order; none where it is no longer there. */
  async #tableNames(place: Dataset, signal: AbortSignal | undefined): Promise<string[]> {
    try {
      const names = await this.#everything(
        pathOf("projects", place.project, "datasets", place.dataset, "tables"),
        (page) =>
          listOf(page.tables).flatMap(
            (entry) => textOf(objectOf(objectOf(entry).tableReference).tableId) ?? [],
          ),
        signal,
        place.project,
      );
      return inOrder(names, (name) => name);
    } catch (error) {
      if (refusedAs(error, "notFound")) return [];
      throw error;
    }
  }

  /** A table's description; undefined for one dropped since it was listed, or that nothing here can read. */
  async #table(
    place: Dataset,
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<IntrospectedTable | undefined> {
    const { project } = this.#settings;
    try {
      const table = await this.#own(
        {
          path: pathOf("projects", place.project, "datasets", place.dataset, "tables", name),
          signal,
        },
        place.project,
      );
      return readTable(table, place, name, project);
    } catch (error) {
      if (refusedAs(error, "notFound") || refusedAs(error, "accessDenied")) return undefined;
      if (error instanceof UnreadableAnswer) throw this.#onTheWay(error);
      throw error;
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "BigQuery runs SQL statements only.");
    }
    if (this.#closed) throw closedError();
    const text = request.text;
    const properties = connectionProperties(this.#context.session);
    const kinds = Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [];
    const params = queryParameters(request.params as SqlParam[], kinds);
    this.#check(text);
    const label = runLabel(options.runId);
    const { dataset } = this.#settings;
    // What a query is however it is asked: as one that runs, or as a plan.
    const query: JsonObject = {
      query: text,
      useLegacySql: false,
      ...(dataset === undefined
        ? {}
        : { defaultDataset: { projectId: dataset.project, datasetId: dataset.dataset } }),
      ...(params.length === 0 ? {} : { parameterMode: "NAMED", queryParameters: params }),
      ...(properties.length === 0 ? {} : { connectionProperties: properties }),
    };
    const control = new RunControl(options);
    control.throwIfStopped();
    const mostBilled = Math.floor(
      Math.min(this.#settings.mostBilled, options.maxReadBytes ?? Number.POSITIVE_INFINITY),
    );
    const translate = (error: unknown): NoviError =>
      error instanceof ServiceError
        ? statementFailure(error, this.#failure({ text, mostBilled }))
        : this.#onTheWay(error);
    let slot: symbol;
    try {
      // A statement's place with the run's first room, or neither: nothing is sent before both.
      slot = await control.leased(
        () => this.#slots.acquire(control),
        (unused) => this.#slots.release(unused, true),
      );
    } catch (error) {
      control.dispose();
      throw control.settle(translate(error));
    }
    const limit = control.engineLimit();
    const lease: Lease = {
      controller: new AbortController(),
      asking: null,
      job: null,
      ended: true,
      page: null,
      limitMs: limit,
      deadline: Date.now() + limit,
      lingering: options.lingering,
      report: options.reportRead,
      reported: false,
      stopped: null,
      slot,
    };
    this.#leases.add(lease);
    control.onStop(() => this.#stop(lease));
    try {
      if (request.describeOnly === true) {
        const fields = await untilStopped(this.#describe(query, lease), control);
        control.dispose();
        this.#release(lease);
        return describedHandle(columnsOf(fields), label);
      }
      const body: JsonObject = {
        ...query,
        // A job of its own, which has a name to stop it by, whatever the statement.
        jobCreationMode: "JOB_CREATION_REQUIRED",
        timeoutMs: FIRST_ANSWER_MS,
        jobTimeoutMs: String(limit),
        maximumBytesBilled: String(mostBilled),
        // The run's label, beside the text and not in it: BigQuery answers a
        // text it has answered before from what it kept, for nothing.
        labels: labelsOf(label),
        formatOptions: { useInt64Timestamp: true },
        ...pageSize(options.maxRows, 0),
        ...(this.#settings.location === undefined ? {} : { location: this.#settings.location }),
      };
      const opened = await untilStopped(
        this.#begin(body, lease, options.maxRows, control.room),
        control,
      );
      return this.#handle(opened, lease, options, control, translate);
    } catch (error) {
      control.dispose();
      const failure = control.settle(translate(error));
      this.#release(lease);
      throw failure;
    }
  }

  /** Refuses what is not one statement that reads, before BigQuery is asked; its reading token is the second lock. */
  #check(text: string): void {
    const statement = checkStatement(text, {
      syntax: this.#context.syntax("sql"),
      reads: READS,
      // `WITH … FROM t |> …`: in GoogleSQL a WITH leads nothing but a query.
      other: (each) =>
        leadingKeyword(each) === null &&
        each.tokens.some((token) => token.kind === "word" && token.text === "FROM"),
    });
    const { tokens } = statement;
    for (const [index, token] of tokens.entries()) {
      if (
        token.kind === "word" &&
        PIPED_WRITES.has(token.text) &&
        tokens[index - 1]?.text === ">" &&
        tokens[index - 2]?.text === "|"
      ) {
        throw notReadOnly(`A query that ends in |> ${token.text}`);
      }
    }
  }

  /**
   * A statement's columns, from a plan of it: a dry run reads nothing and is
   * not billed.
   */
  async #describe(query: JsonObject, lease: Lease): Promise<Field[]> {
    const { project, location } = this.#settings;
    const answer = await this.#rest.json("statements", {
      method: "POST",
      path: pathOf("projects", project, "jobs"),
      scope: "jobs",
      again: "safe",
      signal: lease.controller.signal,
      body: {
        configuration: { dryRun: true, query },
        ...(location === undefined ? {} : { jobReference: { projectId: project, location } }),
      },
    });
    const planned = objectOf(objectOf(answer.statistics).query);
    if (planned.statementType !== undefined && planned.statementType !== "SELECT") {
      throw notReadOnly();
    }
    if (planned.schema === undefined) throw new UnreadableAnswer("The plan names no columns.");
    return readFields(planned.schema);
  }

  /**
   * Starts a statement and waits until it has ended: its columns, and its
   * first rows as they begin. Between one question and the next no
   * connection is held.
   */
  async #begin(
    body: JsonObject,
    lease: Lease,
    maxRows: number | undefined,
    room: RunRoom,
  ): Promise<Opened> {
    const { signal } = lease.controller;
    lease.ended = false;
    const first = this.#openPage(
      lease,
      {
        method: "POST",
        path: pathOf("projects", this.#settings.project, "queries"),
        scope: "read",
        again: "refused",
        body,
        signal,
        outlives: true,
      },
      room,
    );
    lease.asking = first.then(
      (opened) => {
        lease.job = jobOf(opened.around, this.#settings);
        lease.ended = isDone(opened);
        lease.deadline = Date.now() + lease.limitMs;
      },
      (error) => {
        lease.ended = startedNothing(error);
        // Sent again where it was refused, a job may have begun as late as now.
        lease.deadline = Date.now() + lease.limitMs;
      },
    );
    let opened = await first;
    await lease.asking;
    let wait = FIRST_POLL_MS;
    while (!isDone(opened)) {
      if (lease.job === null) throw new UnreadableAnswer("The answer names no job.");
      await pause(wait, signal);
      if (signal.aborted) throw closedError();
      wait = Math.min(LONGEST_POLL_MS, wait * 1.5);
      try {
        opened = await this.#openPage(
          lease,
          this.#results(lease.job, lease, { timeoutMs: "0", ...pageQuery(maxRows, 0) }),
          room,
        );
      } catch (error) {
        // How a job that failed answers. Any other refusal is of the question, and the job goes on.
        if (error instanceof ServiceError && (error.status === 400 || error.status === 499)) {
          lease.ended = true;
        }
        throw error;
      }
    }
    lease.ended = true;
    if (signal.aborted) throw closedError();
    return opened;
  }

  /** The request for a page of a job's results. */
  #results(job: Job, lease: Lease, query: Record<string, string | undefined>): ApiRequest {
    return {
      method: "GET",
      path: pathOf("projects", job.project, "queries", job.id),
      query: { location: job.location, "formatOptions.useInt64Timestamp": "true", ...query },
      scope: "read",
      again: "safe",
      signal: lease.controller.signal,
    };
  }

  /**
   * Sends a request that rows answer, and reads up to the first. Where they
   * come before what describes them, which `described` says is known
   * already, they are passed over and `page` is null: they are asked for
   * again from the start.
   */
  async #openPage(
    lease: Lease,
    request: ApiRequest,
    room: RunRoom,
    described = false,
  ): Promise<Opened> {
    const { stream, token } = await this.#rest.open("statements", request);
    const page = new PageReader(stream, room, token);
    lease.page = page;
    await page.open();
    const around = objectOf(page.envelope());
    if (!page.inRows) {
      lease.page = null;
      return { around, page: null };
    }
    if (described || (around.schema !== undefined && around.jobReference !== undefined)) {
      return { around, page };
    }
    let row = await page.row(Number.POSITIVE_INFINITY);
    while (typeof row === "string") row = await page.row(Number.POSITIVE_INFINITY);
    if (row !== null) throw new UnreadableAnswer("The answer's rows come before its columns.");
    lease.page = null;
    return { around: { ...objectOf(page.envelope()), jobComplete: true }, page: null };
  }

  /** The rows of a statement that has ended, page by page, the first perhaps already begun. */
  #handle(
    opened: Opened,
    lease: Lease,
    options: RunOptions,
    control: RunControl,
    translate: (error: unknown) => NoviError,
  ): RunHandle {
    const { job } = lease;
    const { around } = opened;
    if (job === null || around.schema === undefined) {
      throw new UnreadableAnswer("The answer names no job, or no columns.");
    }
    const { maxRows } = options;
    const fields = readFields(around.schema);
    const total = countOf(around.totalRows);
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, control.room);
    let page = opened.page;
    // Where the next page begins: `from` undefined is the first, and null is past the last.
    let next: { from: string | undefined } | null =
      page === null && total !== undefined && total > 0 ? { from: undefined } : null;
    if (page === null) this.#noteTotals(lease, around);
    let read = 0;
    let end: RunEnd | null = null;
    const source: BatchSource = {
      read: async () => {
        if (end !== null) return end;
        const batch: DriverValue[][] = [];
        meter.begin();
        while (batch.length < ROWS_PER_BATCH) {
          if (page === null) {
            if (next === null) {
              // Fewer rows than the job said it has are not its result.
              if (total !== undefined && read !== total) throw endedEarly();
              end = COMPLETE;
              break;
            }
            if (maxRows !== undefined && read >= maxRows) {
              end = cutBy("rows");
              break;
            }
            // Rows in hand are handed over before more are waited for.
            if (batch.length > 0) break;
            const query = { pageToken: next.from, ...pageQuery(maxRows, read) };
            const following = await this.#openPage(
              lease,
              this.#results(job, lease, query),
              control.room,
              true,
            );
            if (following.page === null) {
              // A page may hold none and name the one after it; rows still to come are not missing otherwise.
              const token = textOf(following.around.pageToken);
              if (token === undefined || token === next.from) throw endedEarly();
              next = { from: token };
              continue;
            }
            page = following.page;
          }
          const text = await page.row(meter.rowLimit + CELL_BYTES * fields.length);
          if (text === null) {
            const rest = objectOf(page.envelope());
            const token = textOf(rest.pageToken);
            next = token === undefined ? null : { from: token };
            page = null;
            lease.page = null;
            this.#noteTotals(lease, rest);
            continue;
          }
          // A row past what the run may still read is not taken in.
          if (text === TOO_LONG) {
            end = cutBy("bytes");
            break;
          }
          // One its room could not take was dropped: the rows end with it.
          if (text === NO_ROOM) {
            const dropped: DriverValue[] = fields.map(() => null);
            droppedRow(dropped, page.dropped);
            batch.push(dropped);
            break;
          }
          if (maxRows !== undefined && read >= maxRows) {
            end = cutBy("rows");
            break;
          }
          const row = readRow(text, fields);
          read += 1;
          batch.push(row);
          if (!meter.add(row)) break;
        }
        return batch.length > 0 ? control.counted(batch, meter.batchBytes) : (end ?? COMPLETE);
      },
      release: async () => this.#release(lease),
      translate,
    };
    return {
      columns: columnsOf(fields),
      batches: new BatchStream(source, control, null),
      engineId: job.id,
      // A row read in part; a whole one is handed over in the batch it was read for.
      readAhead: () => ({ rows: 0, bytes: page?.held ?? 0 }),
    };
  }

  /** Reports what a job read where an answer to its results says all of it, once. */
  #noteTotals(lease: Lease, around: JsonObject): void {
    const bytes = countOf(around.totalBytesProcessed);
    const billed = countOf(around.totalBytesBilled);
    if (bytes !== undefined && billed !== undefined) report(lease, bytes, billed);
  }

  /** Asks a job how far it is, and reports what it read once it has ended; whether it has. */
  async #hasEnded(job: Job, lease: Lease): Promise<boolean> {
    const about = await this.#rest.json("control", {
      method: "GET",
      path: pathOf("projects", job.project, "jobs", job.id),
      query: { location: job.location },
      scope: "jobs",
      again: "safe",
    });
    if (objectOf(about.status).state !== "DONE") return false;
    const statistics = objectOf(about.statistics);
    const query = objectOf(statistics.query);
    const bytes = countOf(query.totalBytesProcessed) ?? countOf(statistics.totalBytesProcessed);
    if (bytes !== undefined) report(lease, bytes, countOf(query.totalBytesBilled) ?? null);
    return true;
  }

  /**
   * Stops a run, once: its requests are closed at once, and its job, where
   * one may be running, is cancelled by name and followed until BigQuery
   * says it is done.
   */
  #stop(lease: Lease): void {
    if (lease.stopped !== null) return;
    lease.controller.abort();
    // The answer that began the run is not closed by the signal; once its rows are read, nothing wants the rest.
    if (lease.ended) lease.page?.destroy();
    // A job that had ended runs no more: its rows only wait to be read.
    lease.stopped = lease.ended
      ? Promise.resolve(CONFIRMED)
      : this.#track(
          this.#stopJob(lease).catch((error: unknown) =>
            waitedOut(lease.deadline, unconfirmed(whyUnconfirmed(error))),
          ),
        );
    lease.lingering?.(lease.stopped);
  }

  async #stopJob(lease: Lease): Promise<StopOutcome> {
    // The answer to the request that started the job is what names it.
    const lost = unconfirmed(
      "The request that started the statement was lost, and with it the statement's name in BigQuery, so it could not be stopped by it. BigQuery ends it at the time limit it was given, which Novi waited for.",
    );
    await Promise.race([lease.asking, waitedOut(lease.deadline, lost)]);
    const { job } = lease;
    if (lease.ended) {
      // It had ended by itself, and what it read is still to be said.
      if (job !== null && lease.report !== undefined) {
        await this.#hasEnded(job, lease).catch(() => undefined);
      }
      return CONFIRMED;
    }
    if (job === null) return waitedOut(lease.deadline, lost);
    await this.#rest.json("control", {
      method: "POST",
      path: `${pathOf("projects", job.project, "jobs", job.id)}/cancel`,
      query: { location: job.location },
      scope: "jobs",
      again: "safe",
    });
    let wait = FIRST_POLL_MS;
    while (!(await this.#hasEnded(job, lease))) {
      if (Date.now() > lease.deadline) {
        return unconfirmed(
          "BigQuery took the request to stop the statement, and had not stopped it by the time limit it was given.",
        );
      }
      await pause(wait);
      wait = Math.min(LONGEST_POLL_MS, wait * 1.5);
    }
    lease.ended = true;
    return CONFIRMED;
  }

  /** Keeps a task that goes on without its run, for closing to wait for. */
  #track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task);
    const done = () => this.#tasks.delete(task);
    task.then(done, done);
    return task;
  }

  /** Gives back what a run holds, its job stopped where it has not ended. */
  #release(lease: Lease): void {
    const { slot, asking } = lease;
    lease.slot = null;
    if (slot === null) return;
    if (lease.ended) lease.controller.abort();
    else this.#stop(lease);
    this.#leases.delete(lease);
    // The request that starts a job is not closed by a stop, so its place is had until it is answered.
    void Promise.resolve(asking).then(() => {
      lease.page?.destroy();
      lease.page = null;
      this.#slots.release(slot, true);
    });
    // What it read, where no answer has said it: a job that was followed, that failed, or whose rows were cut.
    if (lease.report !== undefined && !lease.reported && lease.ended && lease.job !== null) {
      this.#track(this.#hasEnded(lease.job, lease).catch(() => undefined));
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    // Runs in flight end at once, nothing new starts, and their jobs are stopped before the way to do it goes.
    this.#closed = true;
    this.#slots.close();
    for (const lease of [...this.#leases]) this.#stop(lease);
    await Promise.race([Promise.allSettled([...this.#tasks]), pause(CLOSE_MS)]);
    this.#rest.close();
  }
}

/** Reports a job's totals, once. */
function report(lease: Lease, bytes: number, billedBytes: number | null): void {
  if (lease.reported) return;
  lease.reported = true;
  // BigQuery counts the bytes of the columns read, and not the rows.
  const read: RunRead = { rows: null, bytes, billedBytes, final: true };
  lease.report?.(read);
}

/** Whether an answer about a statement's results says they are all there. */
const isDone = (opened: Opened): boolean =>
  opened.page !== null || opened.around.jobComplete === true;

/** The job an answer names, where it does. */
function jobOf(around: JsonObject, settings: Settings): Job | null {
  const { projectId: project, jobId, location } = objectOf(around.jobReference);
  const id = textOf(jobId);
  if (id === undefined) return null;
  return {
    project: textOf(project) ?? settings.project,
    id,
    location: textOf(location) ?? settings.location,
  };
}

/** The rows to ask for in a page: what the run may still take, or as many as BigQuery puts in one. */
const pageSize = (maxRows: number | undefined, read: number): { maxResults?: number } =>
  maxRows === undefined ? {} : { maxResults: Math.min(2 ** 31 - 1, Math.max(1, maxRows - read)) };

const pageQuery = (maxRows: number | undefined, read: number): { maxResults?: string } => {
  const { maxResults } = pageSize(maxRows, read);
  return maxResults === undefined ? {} : { maxResults: String(maxResults) };
};

const columnsOf = (fields: readonly Field[]): RunColumn[] =>
  fields.map((field) => ({
    name: field.name,
    databaseType: field.databaseType,
    baseType: baseTypeOf(field),
  }));

/** What a statement that was only described gives: its columns, and no rows. */
const describedHandle = (columns: RunColumn[], engineId: string): RunHandle => ({
  columns,
  batches: {
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: COMPLETE }) }),
  },
  engineId,
  readAhead: () => ({ rows: 0, bytes: 0 }),
});

/** The run's label as BigQuery takes one: a name and a value of lower-case letters, digits, and dashes, 63 at most. */
const labelsOf = (label: string): JsonObject => ({
  "novi-run": label
    .replace(/^novi-run-/, "")
    .toLowerCase()
    .slice(0, 63),
});

/** What a statement's meaning rests on, as BigQuery takes it with each; anything it does not have is refused. */
function connectionProperties(session: SessionNeeds): JsonObject[] {
  const { time_zone: zone, ...others } = session.settings ?? {};
  const unknown = [...(session.functions ?? []), ...Object.keys(others)];
  if (unknown.length > 0) {
    throw new NoviError(
      "unsupported",
      `Novi does not know how to give BigQuery these: ${unknown.join(", ")}.`,
    );
  }
  return zone === undefined ? [] : [{ key: "time_zone", value: String(zone) }];
}

/** `items` once each, in the order of the names `nameOf` gives, as a listing goes and is gone on with. */
function inOrder<T>(items: readonly T[], nameOf: (item: T) => string): T[] {
  const byName = new Map(items.map((item) => [nameOf(item), item]));
  return [...byName.keys()].sort().map((name) => byName.get(name) as T);
}

/** `work` for each of `items`, a few at once, the results in the items' order. */
async function eachOf<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CATALOG_SOCKETS, items.length) }, worker));
  return results;
}

/** Whether a request of Novi's own was refused for `reason`. */
const refusedAs = (error: unknown, reason: string): boolean =>
  error instanceof NoviError && error.details?.databaseCode === reason;

/** Why a stop could not be confirmed, for an administrator: one of Novi's own sentences, whatever BigQuery said. */
const whyUnconfirmed = (error: unknown): string =>
  error instanceof ServiceError
    ? "BigQuery refused the request to stop the statement, so Novi could not confirm that it stopped. BigQuery ends it at the time limit it was given, which Novi waited for."
    : "The request to stop the statement was not answered, so Novi could not confirm that it stopped. BigQuery ends it at the time limit it was given, which Novi waited for.";

/** The error for rows that ended before their end. */
const endedEarly = (): NoviError =>
  new NoviError(
    "query-failed",
    "BigQuery stopped sending this result before its end. Run the question again.",
  );
