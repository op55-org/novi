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
import { unboundedRoom } from "../../room.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  cutBy,
  RunControl,
  runLabel,
  untilStopped,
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
  type RunRequest,
  type SqlParam,
} from "../../types.ts";
import { readServiceAccount, type ServiceAccount } from "./auth.ts";
import { type FailureContext, ServiceError, sourceFailure, statementFailure } from "./failures.ts";
import { API_HOST, isApiHost } from "./hosts.ts";
import { isLocation, JobRun, jobReference } from "./job.ts";
import { type JsonObject, listOf, objectOf, textOf, UnreadableAnswer } from "./json.ts";
import {
  type ApiRequest,
  CATALOG_SOCKETS,
  closedError,
  type Lane,
  pathOf,
  pause,
  Rest,
} from "./rest.ts";
import { ResultPages } from "./results.ts";
import { type Dataset, datasetOf, readTable, schemaName } from "./tables.ts";
import { baseTypeOf, type Field, queryParameters, readFields, readRow } from "./types.ts";

/**
 * Google BigQuery over its REST API (v2), with no client library, signed in
 * as a service account by its key. Each run is one job of a name Novi gives
 * it (`job.ts`), its values typed parameters, its rows pages of JSON read as
 * they arrive (`results.ts`).
 *
 * A statement that takes longer than a moment is followed by asking for its
 * results again and again, each time for an answer at once, so a run that
 * waits holds no connection open. It is billed at most what the form
 * allows, is told to end at the run's time limit, and is stopped by its
 * name (`jobs.cancel`), which BigQuery then says it has.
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
      // A job of a name of Novi's takes a token that may write (`jobs.insert`
      // has no reading scope), and BigQuery has no mode that only reads: what
      // is not one query is refused before it is sent, and the account's own
      // roles are the lock behind that.
      readOnly: "none",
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

/**
 * Whether `text` is one query however its quotes and comments are read: it
 * begins as one, with no comment before it, and holds nothing that could
 * end it or pipe it on. Of any other, BigQuery is asked first what it is.
 */
const surelyReads = (text: string): boolean =>
  /^[\s(]*(?:SELECT|WITH|FROM)\b/i.test(text) && !/;(?!\s*$)|\|>/.test(text);

class BigqueryConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #rest: Rest;
  /** The jobs of runs in flight, for closing to stop. */
  readonly #jobs = new Set<JobRun>();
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
    if (this.#closed) return closedError();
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
    // The account may run queries in the project, as a question's is run. One that reads no table is not billed.
    const job = this.#job(TEST_LIMIT_MS, "catalog", {});
    const timer = setTimeout(() => job.stop(), TEST_LIMIT_MS);
    try {
      await job.start({
        jobTimeoutMs: String(TEST_LIMIT_MS),
        query: {
          query: "SELECT 1 AS one",
          useLegacySql: false,
          maximumBytesBilled: String(this.#settings.mostBilled),
        },
      });
      await job.results({}, unboundedRoom());
    } catch (error) {
      if (job.signal.aborted && !this.#closed) {
        throw unavailable(
          "BigQuery took the connection's test and did not finish it in half a minute: the project may have none of its capacity free. Try again.",
        );
      }
      throw error instanceof ServiceError
        ? sourceFailure(error, this.#failure())
        : this.#onTheWay(error);
    } finally {
      clearTimeout(timer);
      this.#jobs.delete(job);
      void job.release();
    }
    const where = job.location;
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
    const limitMs = control.engineLimit();
    const job = this.#job(limitMs, "statements", options);
    const release = this.#place(job, slot);
    control.onStop(() => job.stop());
    try {
      if (request.describeOnly === true) {
        const { columns } = await untilStopped(this.#plan(query, job.signal), control);
        control.dispose();
        release();
        return describedHandle(columnsOf(columns), label);
      }
      const begin = async () => {
        if (!surelyReads(text)) await this.#plan(query, job.signal);
        await job.start({
          jobTimeoutMs: String(limitMs),
          // The run's label, beside the text and not in it: BigQuery may answer a
          // text it has answered before from what it kept, for nothing.
          labels: labelsOf(label),
          query: { ...query, maximumBytesBilled: String(mostBilled) },
        });
        return ResultPages.open(job, pageQuery(options.maxRows, 0), control.room);
      };
      const pages = await untilStopped(begin(), control);
      return this.#handle(job, pages, options, control, translate, release);
    } catch (error) {
      control.dispose();
      const failure = control.settle(translate(error));
      release();
      throw failure;
    }
  }

  /** A run's job, which nothing was asked of yet. */
  #job(limitMs: number, lane: Lane, options: Pick<RunOptions, "lingering" | "reportRead">): JobRun {
    const job = new JobRun({
      rest: this.#rest,
      lane,
      project: this.#settings.project,
      location: this.#settings.location,
      limitMs,
      lingering: options.lingering,
      reportRead: options.reportRead,
      track: (task) => this.#track(task),
    });
    this.#jobs.add(job);
    return job;
  }

  /** Gives `job` the place `slot`, and returns what gives both up, once. */
  #place(job: JobRun, slot: symbol): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#jobs.delete(job);
      // Its place is had until nothing of it holds a connection, which a stopped request's grace bounds.
      void job.release().then(() => this.#slots.release(slot, true));
    };
  }

  /** Refuses what is not one statement that reads, before BigQuery is asked. */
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
   * not billed. One BigQuery plans as anything but a query is refused.
   */
  async #plan(query: JsonObject, signal: AbortSignal): Promise<{ columns: Field[] }> {
    const { project, location } = this.#settings;
    const answer = await this.#rest.json("statements", {
      method: "POST",
      path: pathOf("projects", project, "jobs"),
      scope: "jobs",
      again: "safe",
      signal,
      body: {
        jobReference: jobReference(project, location),
        configuration: { dryRun: true, query },
      },
    });
    const planned = objectOf(objectOf(answer.statistics).query);
    if (planned.statementType !== "SELECT") throw notReadOnly();
    const columns = readFields(planned.schema);
    if (columns.length === 0) throw new UnreadableAnswer("The plan names no columns.");
    return { columns };
  }

  /** The rows of a statement that has ended, page by page, the first perhaps already begun. */
  #handle(
    job: JobRun,
    pages: ResultPages,
    options: RunOptions,
    control: RunControl,
    translate: (error: unknown) => NoviError,
    release: () => void,
  ): RunHandle {
    const { maxRows } = options;
    const { fields } = pages;
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, control.room);
    let read = 0;
    let end: RunEnd | null = null;
    /** Rows until the batch is full, the page is, or they end. */
    const nextBatch = async (): Promise<DriverValue[][]> => {
      const batch: DriverValue[][] = [];
      meter.begin();
      while (batch.length < ROWS_PER_BATCH) {
        if (pages.betweenPages) {
          if (!pages.hasMore) {
            pages.finish();
            end = COMPLETE;
            break;
          }
          if (maxRows !== undefined && read >= maxRows) {
            end = cutBy("rows");
            break;
          }
          // Rows in hand are handed over before more are waited for.
          if (batch.length > 0) break;
          await pages.next(pageQuery(maxRows, read), control.room);
          continue;
        }
        const text = await pages.row(meter.rowLimit + CELL_BYTES * fields.length);
        if (text === null) continue;
        // A row past what the run may still read is not taken in.
        if (text === TOO_LONG) {
          end = cutBy("bytes");
          break;
        }
        // One its room could not take was dropped: the rows end with it.
        if (text === NO_ROOM) {
          const dropped: DriverValue[] = fields.map(() => null);
          droppedRow(dropped, pages.dropped);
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
      return batch;
    };
    const source: BatchSource = {
      read: async () => {
        try {
          const batch = end === null ? await nextBatch() : [];
          if (batch.length > 0) return control.counted(batch, meter.batchBytes);
        } catch (error) {
          await job.told();
          throw error;
        }
        // The rows end once what they cost is known, so that whoever counts it counts it with them.
        await job.told();
        return end ?? COMPLETE;
      },
      release: async () => release(),
      translate,
    };
    return {
      columns: columnsOf(fields),
      batches: new BatchStream(source, control, null),
      engineId: job.id,
      // A row read in part; a whole one is handed over in the batch it was read for.
      readAhead: () => ({ rows: 0, bytes: pages.held }),
    };
  }

  /** Keeps a task that goes on without its run, for closing to wait for. */
  #track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task);
    const done = () => this.#tasks.delete(task);
    task.then(done, done);
    return task;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    // Runs in flight end at once, nothing new starts, and their jobs are stopped before the way to do it goes.
    this.#closed = true;
    this.#slots.close();
    for (const job of [...this.#jobs]) job.stop();
    await Promise.race([Promise.allSettled([...this.#tasks]), pause(CLOSE_MS)]);
    this.#rest.close();
  }
}

/** The rows to ask for in a page: what the run may still take, or as many as BigQuery puts in one. */
const pageQuery = (maxRows: number | undefined, read: number): Record<string, string> =>
  maxRows === undefined
    ? {}
    : { maxResults: String(Math.min(2 ** 31 - 1, Math.max(1, maxRows - read))) };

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
