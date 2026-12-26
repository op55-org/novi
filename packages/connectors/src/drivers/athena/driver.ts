import { randomBytes } from "node:crypto";
import {
  type FormChoices,
  type FormSpec,
  type FormValue,
  NoviError,
  type ParamKind,
  SQL_LANGUAGE,
} from "@novi/core";
import { domainOf, REGION } from "../../aws/regions.ts";
import { integerSetting, requiredText, textSetting, tokenSetting } from "../../config.ts";
import { invalidSetting, unavailable } from "../../errors.ts";
import { UnreadableAnswer } from "../../json-rows.ts";
import { isLoopbackName } from "../../outbound.ts";
import { runLabel } from "../../run-control.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  IntrospectedTable,
  IntrospectOptions,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
} from "../../types.ts";
import { type OwnCatalog, type OwnRows, tableFailure } from "../trino-family/columns.ts";
import { constants, tooLong } from "../trino-family/constants.ts";
import { fieldOf } from "../trino-family/fields.ts";
import { ownRows, readingCancelled } from "../trino-family/own-rows.ts";
import { READ_LIMIT, readLimit } from "../trino-family/read-limit.ts";
import { oneRead } from "../trino-family/reads.ts";
import { PagedRuns } from "../trino-family/runs.ts";
import { checkSession } from "../trino-family/session.ts";
import { AthenaFailure, rowOf, textOf, valueReader } from "./answer.ts";
import { tablesOf } from "./catalog.ts";
import {
  AthenaClient,
  type AthenaPlace,
  type AthenaQuery,
  AthenaStatement,
  CATALOG_LISTING,
  databasesOf,
  WORKGROUP_LISTING,
} from "./client.ts";
import { athenaError, noOutput, readsTooMuch } from "./errors.ts";

/**
 * Amazon Athena, engine version 3, through its API with no SDK
 * (`client.ts`). A run is one query in the form's workgroup and data
 * catalog: started with its values beside it (execution parameters,
 * `trino-family/constants.ts`), asked about until it has succeeded, and its
 * result then read through the API, a page at a time and a row at a time
 * from each page.
 *
 * Athena bills by what a query scans, and has no limit a client can send
 * with one: the form's is held here, against what Athena says the query has
 * scanned each time it is asked, and a workgroup's own is the one that is
 * sure. Nor has it a time limit for one query, or a mode that only reads: a
 * statement that does not read is refused before it is sent, and what the
 * access key may do is the last layer (docs/running.md).
 */

/** The time limit for a query of Novi's own: for an Iceberg table's columns, or to test the connection. */
const OWN_TIMEOUT_MS = 120_000;
/** The first version whose SQL is Trino's. */
const OLDEST = 3;
/** The longest text of a query Athena takes, in the bytes of its UTF-8 ("Service Quotas", query string length). */
const QUERY_BYTES = 262_144;
/** The most characters Athena takes in one execution parameter, its quotes included. */
const PARAMETER_CHARACTERS = 1024;
/** Below the fewest queries an account may run at once in any region (20), which all its users share. */
const STATEMENT_LIMIT = 10;

/** What a name or token that travels in a header may hold. */
const HEADER_TEXT = /^[\x21-\x7e]+$/;
/** A workgroup's name, as the API reference gives its form. */
const WORKGROUP = /^[a-zA-Z0-9._-]{1,128}$/;
/** A bucket's name ("General purpose bucket naming rules"), or the alias of an access point, which reads as one. */
const BUCKET = /^(?!.*\.\.)(?!\d+(?:\.\d+){3}$)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** The names buckets of us-east-1 could be given before March 2018, and keep. */
const OLD_BUCKET = /^[a-zA-Z0-9._-]{3,255}$/;

const WORKGROUPS = {
  list: "workgroups",
  requires: ["region", "accessKeyId", "secretAccessKey"],
};
const CATALOGS = { list: "catalogs", requires: WORKGROUPS.requires };
const DATABASES = { list: "databases", requires: [...CATALOGS.requires, "catalog"] };

/** The catalog every account has: the AWS Glue Data Catalog of its region. */
const GLUE = "AwsDataCatalog";

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "region",
          kind: "text",
          label: "Region",
          placeholder: "eu-west-1",
          required: true,
        },
        { key: "accessKeyId", kind: "secret", label: "Access key ID", required: true },
        { key: "secretAccessKey", kind: "secret", label: "Secret access key", required: true },
        { key: "sessionToken", kind: "secret", label: "Session token", advanced: true },
        {
          key: "workgroup",
          kind: "listed",
          label: "Workgroup",
          multiple: false,
          required: true,
          ...WORKGROUPS,
        },
        {
          key: "catalog",
          kind: "listed",
          label: "Data catalog",
          multiple: false,
          required: true,
          ...CATALOGS,
        },
        { key: "schema", kind: "listed", label: "Default database", multiple: false, ...DATABASES },
      ],
    },
    {
      controls: [
        {
          key: "outputLocation",
          kind: "text",
          label: "Where results are written",
          placeholder: "As the workgroup says",
        },
        READ_LIMIT,
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 50,
          integer: true,
          default: STATEMENT_LIMIT,
          advanced: true,
        },
        {
          key: "endpoint",
          kind: "text",
          label: "Endpoint",
          placeholder: "https://athena.eu-west-1.amazonaws.com",
          advanced: true,
        },
      ],
    },
  ],
};

interface Settings {
  place: AthenaPlace;
  workgroup: string;
  catalog: string;
  /** Where a table named without its schema is, in a query written by hand. */
  schema: string | undefined;
  /** Where results are written; undefined for where the workgroup says. */
  output: string | undefined;
  /** The most a query may scan, in bytes. */
  maxReadBytes: number | undefined;
}

/** The address of Athena's API: the region's own, or the one the form gives. */
function endpointOf(config: FormValue, region: string): Pick<AthenaPlace, "host" | "port" | "tls"> {
  const given = textSetting(config, "endpoint");
  if (given === undefined) {
    const domain = domainOf(region);
    if (domain === null) {
      throw invalidSetting(
        `Novi knows Athena's address in AWS's commercial, GovCloud, and China regions. For ${region}, set the endpoint, under advanced options.`,
      );
    }
    return { host: `athena.${region}.${domain}`, port: 443, tls: "verify" };
  }
  const url = URL.parse(given);
  // Plain HTTP only on this machine: anyone in between could read what is asked and answered.
  const local = url?.protocol === "http:" && isLoopbackName(url.hostname);
  if (
    url === null ||
    (url.protocol !== "https:" && !local) ||
    url.pathname !== "/" ||
    url.username + url.password + url.search + url.hash !== ""
  ) {
    throw invalidSetting(
      "Write the endpoint as an https address alone, such as https://athena.eu-west-1.amazonaws.com: no path, query, or user name.",
    );
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port === "" ? (local ? 80 : 443) : Number(url.port),
    tls: local ? "disable" : "verify",
  };
}

/** Whether `text` is an address in Amazon S3 as results are written to: a bucket, and a path in it or none. */
function isResultPlace(text: string, region: string): boolean {
  const bucket = /^s3:\/\/([^/\s]+)(?:\/\S*)?$/.exec(text)?.[1] ?? "";
  return BUCKET.test(bucket) || (region === "us-east-1" && OLD_BUCKET.test(bucket));
}

/** Reads and checks a form's value; `choosing` one whose workgroup and catalog may still be empty. */
function readSettings(config: FormValue, choosing = false): Settings {
  const region = requiredText(config, "region", "Enter the AWS region, such as eu-west-1.");
  if (!REGION.test(region)) {
    throw invalidSetting("Write the region as AWS names it, such as eu-west-1.");
  }
  const accessKeyId = tokenSetting(config, "accessKeyId", "the access key ID");
  if (accessKeyId === undefined) {
    throw invalidSetting("Enter the access key ID.");
  }
  if (!/^[A-Z0-9]{16,128}$/.test(accessKeyId)) {
    throw invalidSetting("Write the access key ID as AWS shows it, such as AKIAIOSFODNN7EXAMPLE.");
  }
  const secretAccessKey = tokenSetting(config, "secretAccessKey", "the secret access key");
  if (secretAccessKey === undefined) {
    throw invalidSetting("Enter the secret access key.");
  }
  const sessionToken = tokenSetting(config, "sessionToken", "the session token");
  if (sessionToken !== undefined && !HEADER_TEXT.test(sessionToken)) {
    throw invalidSetting("Enter the session token as AWS gave it, in one line.");
  }
  if (sessionToken === undefined && accessKeyId.startsWith("ASIA")) {
    throw invalidSetting(
      "This access key belongs to a session, which AWS takes only with its session token, under advanced options. For a data source that lasts, use the access key of an IAM user.",
    );
  }
  const named = (key: string, message: string) =>
    choosing ? (textSetting(config, key) ?? "") : requiredText(config, key, message);
  const workgroup = named("workgroup", "Choose the workgroup Novi's queries run in.");
  if (workgroup !== "" && !WORKGROUP.test(workgroup)) {
    throw invalidSetting(
      "Write the workgroup's name as Athena shows it: letters, digits, periods, hyphens, and underscores alone.",
    );
  }
  const output = textSetting(config, "outputLocation");
  if (output !== undefined && !isResultPlace(output, region)) {
    throw invalidSetting(
      "Write where results are written as an address in Amazon S3, such as s3://my-bucket/athena/.",
    );
  }
  return {
    place: {
      region,
      ...endpointOf(config, region),
      keys: { accessKeyId, secretAccessKey, sessionToken },
      size: integerSetting(config, "maxConnections", STATEMENT_LIMIT, {
        min: 1,
        max: 50,
        label: "Connections at most",
      }),
    },
    workgroup,
    catalog: named("catalog", "Choose the data catalog Novi reads."),
    schema: textSetting(config, "schema"),
    output,
    maxReadBytes: readLimit(config),
  };
}

/** Amazon Athena, over its API. */
export function athenaDriver(): Driver {
  return {
    id: "athena",
    displayName: "Amazon Athena",
    // Its suites have read a stand-in for its API, never the service.
    experimental: true,
    form: FORM,
    schemaChoices: DATABASES,
    async listChoices(config, context, { list, search, limit, signal }) {
      const connection = new AthenaConnection(readSettings(config, true), context);
      try {
        return await connection.choices(list, { search, limit }, signal);
      } finally {
        await connection.close();
      }
    },
    defaultStatementLimit: STATEMENT_LIMIT,
    // The account's queries, which every server of an installation starts together.
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      // Athena's catalogs tell of no keys.
      foreignKeys: false,
      // Athena is asked to stop the query and then says that it ended.
      cancellation: "confirmed",
      // Nothing keeps a query of Athena's from writing: the access key's permissions do.
      readOnly: "none",
      binds: true,
      // No query carries a limit of its own: the account has one for time, a workgroup one for reading.
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: true,
      // Athena's pages have an order it does not tell, and begin only at the first.
      resumesListing: false,
    },
    async connect(config, context) {
      return new AthenaConnection(readSettings(config), context);
    },
  };
}

/** A run's values as Athena's execution parameters. */
function parametersOf(params: readonly SqlParam[], kinds: readonly ParamKind[]): string[] {
  const written = constants(params, kinds);
  if (written.some((each) => [...each].length > PARAMETER_CHARACTERS)) {
    throw new NoviError(
      "invalid-query",
      "Athena takes no value of more than about a thousand characters. Shorten the text this question filters by.",
    );
  }
  return written;
}

class AthenaConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #client: AthenaClient;
  readonly #runs: PagedRuns;

  constructor(settings: Settings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    this.#client = new AthenaClient(settings.place, context);
    this.#runs = new PagedRuns(settings.place.size);
  }

  /** Maps a failure to a `NoviError` a person can act on, with the access key and session token removed. */
  #translate = (error: unknown, statement?: string): unknown => {
    if (this.#client.closed && !(error instanceof NoviError)) {
      return unavailable("This connection to Athena was closed.");
    }
    const { place, catalog, workgroup } = this.#settings;
    const { host, port, region, keys } = place;
    const secrets = [keys.secretAccessKey, keys.sessionToken, keys.accessKeyId];
    return athenaError(error, { host, port, region, catalog, workgroup, secrets }, statement);
  };

  /** A query in the form's workgroup and catalog; `label` begins the token Athena knows the request by. */
  #query(text: string, parameters: readonly string[], label: string): AthenaQuery {
    const { workgroup, catalog, schema, output } = this.#settings;
    if (Buffer.byteLength(text) > QUERY_BYTES) throw tooLong("Athena");
    const token = `${label}-${randomBytes(16).toString("hex")}`;
    return { text, parameters, token, catalog, database: schema, workgroup, output };
  }

  /** Every row of a query of Novi's own, its values as text; rejects with what went wrong as it came. */
  #ask: OwnRows = async (text, params = [], signal) => {
    const statement = new AthenaStatement(this.#client, {
      deadline: Date.now() + OWN_TIMEOUT_MS,
    });
    const query = this.#query(text, parametersOf(params, []), "novi-own");
    return ownRows(statement, () => statement.start(query), rowOf, {
      signal,
      limitMs: OWN_TIMEOUT_MS,
      late: () =>
        unavailable(
          "Athena did not finish a small query within two minutes. It may have too many to run at the moment: try again in a while.",
        ),
    });
  };

  /** What a listing asks of Athena itself. Only a query it ran and failed tells of a table. */
  #own: OwnCatalog = {
    rows: this.#ask,
    failure: (error) =>
      error instanceof AthenaFailure ? tableFailure(this.#translate(error)) : null,
  };

  /** Checks that the workgroup takes queries Novi can write and read; gives its engine's version. */
  async #workgroup(signal: AbortSignal): Promise<string | null> {
    const { workgroup: name, output } = this.#settings;
    const about = await this.#client.workgroup(name, signal);
    if (fieldOf(about, "State") === "DISABLED") {
      throw unavailable(
        `The workgroup "${name}" is turned off. Turn it on in Athena, or choose another.`,
      );
    }
    const configuration = fieldOf(about, "Configuration");
    const engine = textOf(
      fieldOf(fieldOf(configuration, "EngineVersion"), "EffectiveEngineVersion"),
    );
    const version = /^Athena engine version (\d+)/i.exec(engine ?? "")?.[1];
    if (engine !== null && !(Number(version) >= OLDEST)) {
      throw unavailable(
        `The workgroup "${name}" runs ${version === undefined ? "an engine Novi does not know" : `Athena engine version ${version}`}; Novi needs Athena engine version ${OLDEST}. Choose another workgroup, or change its engine in Athena.`,
      );
    }
    const managed = fieldOf(fieldOf(configuration, "ManagedQueryResultsConfiguration"), "Enabled");
    const location = fieldOf(fieldOf(configuration, "ResultConfiguration"), "OutputLocation");
    if (output === undefined && managed !== true && textOf(location) === null) throw noOutput();
    return version ?? null;
  }

  async test(): Promise<{ version: string }> {
    checkSession(this.#context.session, "Athena");
    const { signal } = new AbortController();
    try {
      const version = await this.#workgroup(signal);
      // The catalog is there, and may be read.
      await this.#client.checkCatalog(this.#settings.catalog, signal);
      // A query runs, and its result is written and read: it reads no table.
      await this.#ask("SELECT CAST(? AS varchar)", ["novi"]);
      return { version: `Amazon Athena${version === null ? "" : ` (engine version ${version})`}` };
    } catch (error) {
      throw this.#translate(error);
    }
  }

  /** The names a list of the form offers, in Athena's order. */
  async choices(
    list: string,
    asked: { search: string; limit: number },
    signal: AbortSignal,
  ): Promise<FormChoices> {
    try {
      switch (list) {
        case WORKGROUPS.list:
          return await this.#client.choices(WORKGROUP_LISTING, asked, signal);
        case CATALOGS.list: {
          const found = await this.#client.choices(CATALOG_LISTING, asked, signal);
          // Athena leaves out the catalog every account has where nobody registered it.
          if (!GLUE.toLowerCase().includes(asked.search.toLowerCase())) return found;
          const others = found.choices.filter((name) => name !== GLUE);
          return {
            choices: [GLUE, ...others].slice(0, asked.limit),
            more:
              found.more === null
                ? null
                : found.more + Math.max(0, others.length + 1 - asked.limit),
          };
        }
        default:
          return await this.#client.choices(databasesOf(this.#settings.catalog), asked, signal);
      }
    } catch (error) {
      if (signal.aborted) throw readingCancelled();
      throw this.#translate(error);
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncGenerator<IntrospectedTable[]> {
    try {
      yield* tablesOf(this.#client, this.#own, this.#settings.catalog, options);
    } catch (error) {
      if (options.signal?.aborted) throw readingCancelled();
      throw this.#translate(error);
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== SQL_LANGUAGE ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "Athena runs SQL statements only.");
    }
    checkSession(this.#context.session, "Athena");
    const params = request.params as SqlParam[];
    const kinds = Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [];
    const statement = oneRead(request.text, this.#context.syntax(SQL_LANGUAGE));
    const query = this.#query(statement, parametersOf(params, kinds), runLabel(options.runId));
    const most = Math.min(
      options.maxReadBytes ?? Number.POSITIVE_INFINITY,
      this.#settings.maxReadBytes ?? Number.POSITIVE_INFINITY,
    );
    return this.#runs.run(
      options,
      (control) => {
        const running = new AthenaStatement(this.#client, {
          room: control.room,
          reportRead: options.reportRead,
          tooMuch: (scanned) => (scanned > most ? readsTooMuch() : null),
          deadline: Date.now() + control.engineLimit(),
        });
        return {
          statement: running,
          start: async () => {
            const described = await running.start(query);
            const readers = described.map(valueReader);
            return {
              columns: described.map(({ name, type, baseType }) => ({
                name,
                databaseType: type,
                baseType,
              })),
              valuesOf: (row) => {
                const values = rowOf(row);
                if (values.length !== readers.length) {
                  throw new UnreadableAnswer("A row has not as many values as there are columns.");
                }
                return readers.map((read, index) => {
                  const value = values[index];
                  return value === null || value === undefined ? null : read(value);
                });
              },
            };
          },
        };
      },
      (error) => this.#translate(error, statement),
    );
  }

  async close(): Promise<void> {
    // Runs in flight end at once: their queries are stopped, which Athena is
    // given the time to confirm before its connections close.
    this.#runs.close();
    await this.#client.close();
  }
}
