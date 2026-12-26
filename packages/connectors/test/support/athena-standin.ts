import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { signerOf } from "./aws-signature.ts";
import {
  type ServiceColumn,
  type ServiceEngine,
  ServiceFailure,
  type ServiceStatement,
} from "./trino-engine.ts";

/**
 * A stand-in for Amazon Athena, written from its API reference, the
 * examples in AWS's CLI reference, and AWS's published model of it (REST
 * JSON: a method and path for each operation). Each operation is answered
 * with what they show it to answer, a stop with no body at all, and a query
 * asked to stop goes on being told of as running for a while.
 * It is as strict as they are: every request's signature is checked apart
 * from the driver's own signer, a query's parts and a listing's pages are
 * held to the lengths the model gives, a result is there only once its query
 * has succeeded, and a page's token leads only forward. What no client of
 * Athena's sends is refused and kept in `problems`, which tests hold to be
 * empty.
 *
 * Its queries run on DuckDB (`trino-engine.ts`). `script` answers in its
 * place, for what Athena or what stands before it may answer.
 */

/** The key the stand-in knows, unless it is given others. */
export const ATHENA_KEY = {
  accessKeyId: "AKIASTANDIN000000001",
  secretAccessKey: "stand-in/secret+key=0123456789",
};

/** A workgroup, as `GetWorkGroup` tells of it. */
export interface StandInWorkgroup {
  state?: "ENABLED" | "DISABLED";
  engine?: string;
  /** Where its results are written; null for a workgroup that does not say. */
  output?: string | null;
  managed?: boolean;
  /** `BytesScannedCutoffPerQuery`. */
  cutoff?: number;
}

/** A table as `TableMetadata` has it. */
export interface StandInTable {
  Name: string;
  TableType?: string;
  Columns: { Name: string; Type?: string; Comment?: string }[];
  PartitionKeys?: { Name: string; Type?: string; Comment?: string }[];
  Parameters?: Record<string, string>;
}

/** Each catalog's databases, each with its tables. */
export type StandInCatalogs = Record<string, Record<string, StandInTable[]>>;

const text = (Name: string, Comment?: string) => ({
  Name,
  Type: "string",
  ...(Comment === undefined ? {} : { Comment }),
});
const typed = (Name: string, Type: string) => ({ Name, Type });

/**
 * The fixture's tables as AWS Glue describes them: types by Hive's names,
 * the partition column apart, and an Iceberg table as Iceberg's own library
 * writes one, with a column dropped since and an instant as `timestamp`.
 */
export const FIXTURE_CATALOGS: StandInCatalogs = {
  AwsDataCatalog: {
    shop: [
      {
        Name: "big_orders",
        TableType: "VIRTUAL_VIEW",
        Columns: [
          typed("id", "int"),
          typed("customer_id", "int"),
          typed("total", "decimal(12,2)"),
          typed("created_at", "timestamp"),
          text("region"),
        ],
        Parameters: { presto_view: "true", comment: "Presto View" },
      },
      {
        Name: "customers",
        TableType: "EXTERNAL_TABLE",
        Columns: [typed("id", "int"), text("name", "Full name")],
        Parameters: { EXTERNAL: "TRUE", comment: "People who buy" },
      },
      {
        Name: "orders",
        TableType: "EXTERNAL_TABLE",
        Columns: [
          typed("id", "int"),
          typed("customer_id", "int"),
          typed("total", "decimal(12,2)"),
          typed("created_at", "timestamp"),
        ],
        PartitionKeys: [text("region")],
        Parameters: { EXTERNAL: "TRUE" },
      },
      {
        Name: "types_demo",
        TableType: "EXTERNAL_TABLE",
        Columns: [
          typed("id", "int"),
          typed("instant", "timestamp"),
          { Name: "label", Type: "string", Comment: "As Glue keeps it" },
          text("dropped_since"),
        ],
        Parameters: { table_type: "ICEBERG", metadata_location: "s3://lake/types_demo/1.json" },
      },
    ],
    archive: [
      {
        Name: "old_orders",
        TableType: "EXTERNAL_TABLE",
        Columns: [typed("id", "bigint"), typed("closed", "date")],
        PartitionKeys: [],
        Parameters: { EXTERNAL: "TRUE" },
      },
    ],
  },
};

export interface AthenaStandInOptions {
  engine?: ServiceEngine;
  region?: string;
  /** The keys it knows, by their ids. */
  keys?: Record<string, { secret: string; token?: string }>;
  workgroups?: Record<string, StandInWorkgroup>;
  catalogs?: StandInCatalogs;
  /** At most this many items a page of a listing, fewer than were asked for. */
  listingPage?: number;
  /** How often a query asked to stop is still told of as it was; once when absent. */
  stopsAfter?: number;
}

/** A request as the stand-in received it. */
export interface ReceivedByAthena {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Answers a request itself and says so; false leaves it to the stand-in. */
export type AthenaScript = (
  received: ReceivedByAthena,
  reply: http.ServerResponse,
) => boolean | Promise<boolean>;

/** A query as the stand-in holds it. */
interface Held {
  id: string;
  token: string;
  body: string;
  text: string;
  workgroup: string;
  kind: "DML" | "UTILITY" | "DDL";
  statement: ServiceStatement | null;
  state: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  /** How often it is still told of as it was, once it was asked to stop; null until then. */
  stopping: number | null;
  failure: ServiceFailure | null;
  columns: ServiceColumn[];
  /** The rows read off the engine and not yet asked past, the first of them at `base`. */
  rows: Row[];
  base: number;
  over: boolean;
  /** Where its result is written; null where its workgroup keeps it. */
  output: string | null;
  /** The catalog and database it was started in. */
  context: Record<string, string | undefined>;
}

type Row = { Data: { VarCharValue?: string }[] };

/** An error as Athena answers one. */
class Refused extends Error {
  readonly type: string;
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(type: string, message: string, status = 400, extra: Record<string, unknown> = {}) {
    super(message);
    this.type = type;
    this.status = status;
    this.extra = extra;
  }
}

const invalid = (message: string, code = "INVALID_INPUT") =>
  new Refused("InvalidRequestException", message, 400, { AthenaErrorCode: code });

/** The number each failure has in "Athena error catalog". */
const ERROR_TYPES: Record<string, number> = {
  SYNTAX_ERROR: 1006,
  TABLE_NOT_FOUND: 1110,
  INVALID_CAST_ARGUMENT: 1001,
  CATALOG_NOT_FOUND: 1301,
};

/** A value of Trino's protocol as the text Athena's results have for it. */
function shown(value: unknown, type: string): string {
  if (type === "varbinary") {
    const bytes = Buffer.from(String(value), "base64").toString("hex");
    return bytes.replace(/(..)(?=.)/g, "$1 ");
  }
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === null ? "null" : shown(item, "")));
    if (!type.startsWith("row")) return `[${items.join(", ")}]`;
    const names = [...type.matchAll(/"((?:[^"]|"")*)"/g)].map(([, name]) => name);
    return `{${items.map((item, index) => `${names[index]}=${item}`).join(", ")}}`;
  }
  // A number written as it is, or a boolean.
  return JSON.stringify(value);
}

/** The `Precision` AWS's example of `get-query-results` shows for a type that is no decimal; 0 for the others. */
const PRECISIONS: Record<string, number> = { varchar: 2_147_483_647, integer: 10 };

/** A column as `ColumnInfo` has it: the type's name, and a decimal's digits beside it. */
function columnInfo({ name, type }: ServiceColumn) {
  const digits = /^decimal\((\d+),\s*(\d+)\)$/.exec(type);
  const Type = type.replace(/\(.*\)/, "");
  return {
    CatalogName: "hive",
    SchemaName: "",
    TableName: "",
    Name: name,
    Label: name,
    Type,
    Precision: digits === null ? (PRECISIONS[Type] ?? 0) : Number(digits[1]),
    Scale: digits === null ? 0 : Number(digits[2]),
    Nullable: "UNKNOWN",
    CaseSensitive: Type === "varchar",
  };
}

/** A table as `ListTableMetadata` answers it: with when it was made, and an empty comment for a column without. */
const tableInfo = ({ Name, Columns, ...rest }: StandInTable) => ({
  Name,
  CreateTime: 1586553454,
  ...rest,
  Columns: Array.isArray(Columns)
    ? Columns.map((column) => ({ ...column, Comment: column.Comment ?? "" }))
    : Columns,
});

export class AthenaStandIn {
  readonly received: ReceivedByAthena[] = [];
  /** What it was sent that no client of Athena's sends. */
  readonly problems: string[] = [];
  /** Answers in the stand-in's place where it says so. */
  script: AthenaScript | null = null;
  readonly #options: AthenaStandInOptions;
  readonly #server: http.Server;
  readonly #held = new Map<string, Held>();
  /** The tokens its pages gave, each with what it goes on with and from where. */
  readonly #tokens = new Map<string, { of: string; at: number }>();

  constructor(options: AthenaStandInOptions = {}) {
    this.#options = options;
    this.#server = http.createServer((request, reply) => {
      this.#answer(request, reply).catch((error: unknown) => {
        if (error instanceof Refused) {
          refuse(reply, error.type, error.message, error.status, error.extra);
          return;
        }
        this.problems.push(`The stand-in failed: ${String(error)}`);
        reply.destroy();
      });
    });
  }

  async start(port = 0): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(port, "127.0.0.1", resolve);
    });
    return this.port;
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const held of this.#held.values()) this.#over(held);
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#server.closeAllConnections();
    await closed;
  }

  /** The queries started, by the tokens they were started with. */
  get started(): { token: string; text: string; state: string }[] {
    return [...this.#held.values()].map(({ token, text: query, state }) => ({
      token,
      text: query,
      state,
    }));
  }

  /** The rows read so far by the query a run started; null once nothing of it runs. */
  running(label: string): number | null {
    for (const held of this.#held.values()) {
      if (held.token.startsWith(`${label}-`) && /^(?:QUEUED|RUNNING)$/.test(held.state)) {
        return held.statement?.read.rows ?? 0;
      }
    }
    return null;
  }

  #problem(message: string): Refused {
    this.problems.push(message);
    return invalid(message);
  }

  async #answer(request: http.IncomingMessage, reply: http.ServerResponse): Promise<void> {
    const pieces: Buffer[] = [];
    for await (const piece of request as AsyncIterable<Buffer>) pieces.push(piece);
    const received: ReceivedByAthena = {
      method: request.method ?? "",
      path: request.url ?? "",
      headers: request.headers,
      body: Buffer.concat(pieces).toString("utf8"),
    };
    this.received.push(received);
    if (this.script !== null && (await this.script(received, reply))) return;
    const { keys } = this.#options;
    const checked = signerOf(request, received.body, {
      region: this.#options.region ?? "eu-west-1",
      service: "athena",
      keyOf: (id) =>
        keys === undefined
          ? id === ATHENA_KEY.accessKeyId
            ? { secret: ATHENA_KEY.secretAccessKey }
            : undefined
          : keys[id],
    });
    if ("refused" in checked) {
      throw new Refused(checked.refused, "The request is not signed as it must be.", 403);
    }
    this.#checkSigned(request);
    const answer = await this.#operation(received);
    if (answer === null) succeed(reply);
    else json(reply, answer);
  }

  /** What AWS asks to be signed: the host and every `x-amz-*` header, within five minutes of its time. */
  #checkSigned({ headers }: http.IncomingMessage): void {
    const names =
      /SignedHeaders=([^,]+)/.exec(String(headers.authorization))?.[1]?.split(";") ?? [];
    const toSign = Object.keys(headers).filter((each) => each.startsWith("x-amz-"));
    for (const name of ["host", ...toSign]) {
      if (!names.includes(name)) throw this.#problem(`The header ${name} is not signed.`);
    }
    const [, day = "", clock = ""] = /^(\d{8})T(\d{6})Z$/.exec(String(headers["x-amz-date"])) ?? [];
    const at = Date.parse(
      `${day.replace(/(....)(..)(..)/, "$1-$2-$3")}T${clock.replace(/(..)(..)(..)/, "$1:$2:$3")}Z`,
    );
    if (!(Math.abs(Date.now() - at) < 300_000)) {
      throw new Refused("InvalidSignatureException", "Signature expired: it is now too late", 403);
    }
  }

  /** What an operation is answered with; null for one whose success is all there is. */
  async #operation({ method, path, headers, body }: ReceivedByAthena): Promise<object | null> {
    const url = new URL(path, "http://stand-in");
    const parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
    const [, name = "", , database = ""] = parts;
    // Every other part of a path is a name: `GET data-catalogs/*/databases`.
    const route = `${method} ${parts.map((part, index) => (index % 2 === 0 ? part : "*")).join("/")}`;
    const query = (...allowed: string[]): Record<string, string> => {
      for (const key of url.searchParams.keys()) {
        if (!allowed.includes(key)) throw this.#problem(`${route} takes no ${key}.`);
      }
      return Object.fromEntries(url.searchParams);
    };
    if (method === "POST" && headers["content-type"] !== "application/json") {
      throw this.#problem("A body was posted that is not said to be JSON.");
    }
    if (method === "GET" && body !== "") throw this.#problem("A GET was sent with a body.");
    switch (route) {
      case "POST query-executions":
        return { QueryExecutionId: await this.#start(body) };
      case "GET query-executions/*":
        query();
        return { QueryExecution: this.#execution(this.#query(name)) };
      case "POST query-executions/*/stop":
        this.#stop(this.#query(name));
        return null;
      case "GET query-executions/*/results":
        return this.#results(
          this.#query(name),
          query("MaxResults", "NextToken", "QueryResultType"),
        );
      case "GET data-catalogs":
        return this.#listed(
          url.pathname,
          "DataCatalogsSummary",
          Object.keys(this.#catalogs).map((CatalogName) => ({ CatalogName, Type: "GLUE" })),
          query("MaxResults", "NextToken", "WorkGroup"),
          2,
        );
      case "GET data-catalogs/*/databases": {
        const databases = Object.keys(this.#catalog(name)).map((Name) => ({ Name }));
        return this.#listed(
          url.pathname,
          "DatabaseList",
          databases,
          query("MaxResults", "NextToken", "WorkGroup"),
        );
      }
      case "GET data-catalogs/*/databases/*/tables": {
        const tables = this.#catalog(name)[database];
        if (tables === undefined) {
          throw new Refused("MetadataException", `Database ${database} not found`);
        }
        const asked = query(
          "MaxResults",
          "NextToken",
          "WorkGroup",
          "Expression",
          "AttributesToGet",
        );
        return this.#listed(url.pathname, "TableMetadataList", tables.map(tableInfo), asked);
      }
      case "GET workgroups":
        return this.#listed(
          url.pathname,
          "WorkGroups",
          Object.entries(this.#workgroups).map(([Name, { state, engine }]) => ({
            Name,
            State: state ?? "ENABLED",
            Description: "",
            CreationTime: 1573677174.105,
            EngineVersion: engineVersion(engine),
          })),
          query("MaxResults", "NextToken"),
        );
      case "GET workgroups/*": {
        query();
        const { state = "ENABLED", engine, output, managed, cutoff } = this.#workgroup(name);
        return {
          WorkGroup: {
            Name: name,
            State: state,
            Configuration: {
              // One that keeps its results itself has no other place for them.
              ResultConfiguration:
                output === null || managed === true ? {} : { OutputLocation: output ?? OUTPUT },
              ...(managed === undefined
                ? {}
                : { ManagedQueryResultsConfiguration: { Enabled: managed } }),
              EnforceWorkGroupConfiguration: false,
              PublishCloudWatchMetricsEnabled: true,
              ...(cutoff === undefined ? {} : { BytesScannedCutoffPerQuery: cutoff }),
              RequesterPaysEnabled: false,
              EngineVersion: engineVersion(engine),
            },
            Description: "",
            CreationTime: 1573677174.105,
          },
        };
      }
    }
    this.problems.push(`No operation of Athena's: ${method} ${path}`);
    throw new Refused("UnknownOperationException", "The operation is not recognized", 404);
  }

  get #catalogs(): StandInCatalogs {
    return this.#options.catalogs ?? FIXTURE_CATALOGS;
  }

  #catalog(name: string): Record<string, StandInTable[]> {
    const found = this.#catalogs[name];
    if (found === undefined) throw invalid(`DataCatalog ${name} was not found`);
    return found;
  }

  get #workgroups(): Record<string, StandInWorkgroup> {
    return this.#options.workgroups ?? { primary: {} };
  }

  #workgroup(name: string): StandInWorkgroup {
    const found = this.#workgroups[name];
    if (found === undefined) throw invalid(`WorkGroup ${name} is not found.`);
    return found;
  }

  /** The token of the page of `of` that begins at `at`, which only that listing or result takes. */
  #tokenFor(of: string, at: number): { NextToken: string } {
    const NextToken = `${randomBytes(9).toString("base64")}/+=`;
    this.#tokens.set(NextToken, { of, at });
    return { NextToken };
  }

  /** Where the page of `of` asked for begins; refuses a token no page of it gave. */
  #from(of: string, token: string | undefined): number {
    if (token === undefined) return 0;
    const issued = this.#tokens.get(token);
    if (issued === undefined || issued.of !== of) {
      throw this.#problem("Invalid NextToken: no page of this gave it.");
    }
    return issued.at;
  }

  /** A page of the listing `of`: `MaxResults` items from where `NextToken` says. */
  #listed(of: string, key: string, items: unknown[], asked: Record<string, string>, least = 1) {
    const most = Number(asked.MaxResults ?? 50);
    if (!Number.isInteger(most) || most < least || most > 50) {
      throw this.#problem(`MaxResults must be from ${least} to 50.`);
    }
    const from = this.#from(of, asked.NextToken);
    const to = from + Math.min(most, this.#options.listingPage ?? most);
    return {
      [key]: items.slice(from, to),
      ...(to < items.length ? this.#tokenFor(of, to) : {}),
    };
  }

  #query(id: string): Held {
    const held = this.#held.get(id);
    if (held === undefined) throw invalid(`QueryExecution ${id} was not found`);
    return held;
  }

  async #start(body: string): Promise<string> {
    const asked = JSON.parse(body) as Record<string, unknown>;
    const known = [
      "QueryString",
      "ClientRequestToken",
      "QueryExecutionContext",
      "WorkGroup",
      "ResultConfiguration",
      "ExecutionParameters",
    ];
    for (const key of Object.keys(asked)) {
      if (!known.includes(key)) throw this.#problem(`StartQueryExecution was sent ${key}.`);
    }
    const query = asked.QueryString;
    const token = asked.ClientRequestToken;
    const parameters = asked.ExecutionParameters ?? [];
    const context = (asked.QueryExecutionContext ?? {}) as Record<string, string | undefined>;
    const { Catalog: catalog, Database: database } = context;
    if (typeof query !== "string" || query === "" || Buffer.byteLength(query) > 262_144) {
      throw this.#problem("A query is from 1 to 262,144 bytes long.");
    }
    if (typeof token !== "string" || token.length < 32 || token.length > 128) {
      throw this.#problem("A ClientRequestToken has from 32 to 128 characters.");
    }
    if (
      !Array.isArray(parameters) ||
      (asked.ExecutionParameters !== undefined && parameters.length === 0) ||
      parameters.some((each) => typeof each !== "string" || each === "" || [...each].length > 1024)
    ) {
      throw this.#problem("Execution parameters are texts of 1 to 1,024 characters, one at least.");
    }
    const earlier = [...this.#held.values()].find((held) => held.token === token);
    if (earlier !== undefined) {
      if (earlier.body !== body) throw invalid("Idempotent parameters do not match");
      return earlier.id;
    }
    const workgroup = String(asked.WorkGroup ?? "primary");
    const { state, output, managed, cutoff } = this.#workgroup(workgroup);
    if (state === "DISABLED") throw invalid(`WorkGroup ${workgroup} is disabled.`);
    const given = (asked.ResultConfiguration as { OutputLocation?: string } | undefined)
      ?.OutputLocation;
    const own = output === null || managed === true ? undefined : (output ?? OUTPUT);
    const written = given ?? own;
    if (written === undefined && managed !== true) {
      throw invalid(
        "No output location provided. An output location is required either through the Workgroup result configuration setting or as an API input.",
      );
    }
    const id = randomUUID();
    const held: Held = {
      id,
      token,
      body,
      text: query,
      workgroup,
      kind: /^\s*(?:--[^\n]*\n\s*)*\(*\s*(?:SELECT|WITH|VALUES|TABLE)\b/i.test(query)
        ? "DML"
        : /^\s*EXPLAIN\b/i.test(query)
          ? "UTILITY"
          : "DDL",
      statement: null,
      state: "QUEUED",
      stopping: null,
      failure: null,
      columns: [],
      rows: [],
      base: 0,
      over: false,
      output: written === undefined ? null : `${written}${id}.csv`,
      context,
    };
    this.#held.set(id, held);
    void this.#run(held, parameters as string[], catalog, database, cutoff);
    return id;
  }

  async #run(
    held: Held,
    parameters: string[],
    catalog: string | undefined,
    database: string | undefined,
    cutoff: number | undefined,
  ): Promise<void> {
    try {
      if (/;\s*$/.test(held.text)) {
        throw new ServiceFailure(
          "SYNTAX_ERROR",
          `line 1:${held.text.lastIndexOf(";") + 1}: mismatched input ';'. Expecting: <EOF>`,
        );
      }
      if (catalog === undefined || this.#catalogs[catalog] === undefined) {
        throw new ServiceFailure("CATALOG_NOT_FOUND", `line 1:1: Catalog '${catalog}' not found`);
      }
      const engine = this.#options.engine;
      if (engine === undefined) throw new Error("This stand-in runs no queries.");
      const statement = await engine.start(held.text, parameters, database);
      held.statement = statement;
      if (held.state !== "QUEUED" || held.over) {
        statement.cancel();
        return;
      }
      held.state = "RUNNING";
      if (cutoff !== undefined && statement.wouldRead > cutoff) {
        held.failure = new ServiceFailure("", "Bytes scanned limit was exceeded");
        this.#cancelled(held);
        return;
      }
      held.columns = await statement.columns;
      // It has succeeded once its first rows are there: the rest is read as it is asked for.
      await this.#fill(held, 2);
      if (held.state === "RUNNING" && held.stopping === null) held.state = "SUCCEEDED";
    } catch (error) {
      if (held.state === "CANCELLED" || held.stopping !== null) return;
      held.failure =
        error instanceof ServiceFailure
          ? error
          : new ServiceFailure("GENERIC_INTERNAL_ERROR", String(error), "INTERNAL_ERROR");
      held.state = "FAILED";
      this.#over(held);
    }
  }

  /** Reads rows off the engine until those up to `end` are there, or there are no more. */
  async #fill(held: Held, end: number): Promise<void> {
    if (held.kind === "DML" && held.base === 0 && held.rows.length === 0) {
      held.rows.push({ Data: held.columns.map(({ name }) => ({ VarCharValue: name })) });
    }
    while (!held.over && held.base + held.rows.length < end) {
      const more = await held.statement?.rows();
      if (more === null || more === undefined) {
        held.over = true;
        return;
      }
      for (const row of more) {
        held.rows.push({
          Data: row.map((value, index) =>
            value === null ? {} : { VarCharValue: shown(value, held.columns[index]?.type ?? "") },
          ),
        });
      }
    }
  }

  async #results(held: Held, asked: Record<string, string>): Promise<object> {
    if (held.state !== "SUCCEEDED") {
      throw invalid(`Query has not yet finished. Current state: ${held.state}`);
    }
    const most = Number(asked.MaxResults ?? 1000);
    if (!Number.isInteger(most) || most < 1 || most > 1000) {
      throw this.#problem("MaxResults must be from 1 to 1000.");
    }
    const from = this.#from(held.id, asked.NextToken);
    if (from < held.base) throw invalid("Invalid NextToken");
    held.rows.splice(0, from - held.base);
    held.base = from;
    await this.#fill(held, from + most + 1);
    const rows = held.rows.slice(0, most);
    return {
      UpdateCount: 0,
      // The rows before what describes them, which nothing says the order of.
      ResultSet: {
        Rows: rows,
        ResultSetMetadata: { ColumnInfo: held.columns.map(columnInfo) },
      },
      ...(held.rows.length > most ? this.#tokenFor(held.id, from + most) : {}),
    };
  }

  #execution(held: Held) {
    if (held.stopping === 0) this.#cancelled(held);
    else if (held.stopping !== null) held.stopping -= 1;
    const { id, text: query, kind, state, failure, workgroup, output, context } = held;
    const over = /^(?:SUCCEEDED|FAILED|CANCELLED)$/.test(state);
    const type = ERROR_TYPES[failure?.errorName ?? ""];
    const reason =
      failure === null
        ? undefined
        : [failure.errorName, failure.message].filter((part) => part !== "").join(": ");
    return {
      QueryExecutionId: id,
      Query: query,
      StatementType: kind,
      ResultConfiguration: output === null ? {} : { OutputLocation: output },
      ...(output === null ? { ManagedQueryResultsConfiguration: { Enabled: true } } : {}),
      QueryExecutionContext: context,
      Status: {
        State: state,
        ...(reason === undefined ? {} : { StateChangeReason: reason }),
        SubmissionDateTime: 1593469842.665,
        ...(over ? { CompletionDateTime: 1593469846.486 } : {}),
        ...(state === "FAILED"
          ? {
              AthenaError: {
                ErrorCategory: 2,
                ...(type === undefined ? {} : { ErrorType: type }),
                Retryable: false,
                ErrorMessage: reason,
              },
            }
          : {}),
      },
      Statistics: {
        EngineExecutionTimeInMillis: 3600,
        DataScannedInBytes: held.statement?.read.bytes ?? 0,
        TotalExecutionTimeInMillis: 3821,
        QueryQueueTimeInMillis: 1,
        QueryPlanningTimeInMillis: 1175,
      },
      WorkGroup: workgroup,
      EngineVersion: engineVersion(undefined),
    };
  }

  #cancelled(held: Held): void {
    held.state = "CANCELLED";
    held.stopping = null;
    this.#over(held);
  }

  /** Stops a query's work, which is told of only later (`#execution`). */
  #stop(held: Held): void {
    if (!/^(?:QUEUED|RUNNING)$/.test(held.state) || held.stopping !== null) return;
    held.stopping = this.#options.stopsAfter ?? 1;
    this.#over(held);
  }

  #over(held: Held): void {
    held.over = true;
    held.statement?.cancel();
  }
}

const OUTPUT = "s3://stand-in-results/";

const engineVersion = (effective: string | undefined) => ({
  SelectedEngineVersion: "AUTO",
  EffectiveEngineVersion: effective ?? "Athena engine version 3",
});

/** Answers that an operation succeeded, which is all AWS says of a stop: a 200 without a body. */
export function succeed(reply: http.ServerResponse): void {
  reply.writeHead(200, { "Content-Length": "0" }).end();
}

/** Answers with a document. */
export function json(reply: http.ServerResponse, body: unknown): void {
  reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

/** Answers with an error, as REST JSON has one: its type in a header, its members in the body. */
export function refuse(
  reply: http.ServerResponse,
  type: string,
  message: string,
  status = 400,
  extra: Record<string, unknown> = {},
): void {
  reply
    .writeHead(status, { "Content-Type": "application/json", "X-Amzn-ErrorType": type })
    .end(JSON.stringify({ ...extra, Message: message }));
}
