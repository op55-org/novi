import {
  type FormChoices,
  type FormSpec,
  type FormValue,
  NoviError,
  type ParamKind,
  SQL_LANGUAGE,
} from "@novi/core";
import {
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
  tokenSetting,
} from "../../config.ts";
import { invalidSetting, unavailable } from "../../errors.ts";
import { exactNumbers } from "../../exact-json.ts";
import { UnreadableAnswer } from "../../json-rows.ts";
import { runLabel } from "../../run-control.ts";
import {
  type ConnectContext,
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunHandle,
  type RunOptions,
  type RunRequest,
  type SqlParam,
} from "../../types.ts";
import { type OwnCatalog, type OwnRows, tableFailure } from "../trino-family/columns.ts";
import { constant, constants, tooLong } from "../trino-family/constants.ts";
import { ownRows } from "../trino-family/own-rows.ts";
import { READ_LIMIT, readLimit } from "../trino-family/read-limit.ts";
import { oneRead } from "../trino-family/reads.ts";
import { PagedRuns } from "../trino-family/runs.ts";
import { checkSession } from "../trino-family/session.ts";
import { trinoBaseType } from "../trino-family/types.ts";
import { TrinoFailure, TrinoRefusal, valueReader } from "./answer.ts";
import { schemasHolding, tablesOf } from "./catalog.ts";
import { TrinoClient, TrinoStatement } from "./client.ts";
import { trinoError } from "./errors.ts";

/**
 * Trino 418 and later, and what speaks its client protocol, over HTTP with
 * no client library (`client.ts`). Each run is one statement in a session of
 * its own: the catalog the form names, UTC, and the run's limits as session
 * properties. A run's values travel as constants beside its statement
 * (`EXECUTE IMMEDIATE … USING`, `trino-family/constants.ts`), which is why
 * 418 is the oldest. Rows are read one at a time from each page as it
 * arrives, so a page is never held whole.
 *
 * Trino has no read-only mode for a session. A statement that does not read
 * is refused before it is sent, and what the account may do is the last
 * layer (docs/running.md).
 */

/** The time limit for reading the catalog and testing the connection. */
const OWN_TIMEOUT_MS = 60_000;
/** The longest text a coordinator takes unless it is told otherwise (`query.max-length`), as Java counts characters. */
const QUERY_CHARACTERS = 1_000_000;
/** The first version with `EXECUTE IMMEDIATE`. */
const OLDEST = 418;

const TLS_MODES = ["verify", "require", "disable"] as const;
const SIGN_INS = ["password", "token", "none"] as const;

/** What a name that travels in a header may hold. */
const HEADER_TEXT = /^[\x20-\x7e]+$/;

const CATALOGS = { list: "catalogs", requires: ["host", "user", "password", "token"] };
const SCHEMAS = { list: "schemas", requires: [...CATALOGS.requires, "catalog"] };

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "host",
          kind: "text",
          label: "Host",
          placeholder: "trino.example.com",
          required: true,
        },
        {
          key: "port",
          kind: "number",
          label: "Port",
          min: 1,
          max: 65_535,
          integer: true,
          default: 443,
        },
        {
          key: "signIn",
          kind: "choice",
          label: "Sign in with",
          options: [
            { value: "password", label: "User name and password" },
            { value: "token", label: "Token (JWT)" },
            { value: "none", label: "User name alone" },
          ],
          default: "password",
        },
        {
          key: "user",
          kind: "text",
          label: "User name",
          placeholder: "novi_reader",
          required: true,
          visibleWhen: { key: "signIn", in: ["password", "none"] },
        },
        {
          key: "password",
          kind: "secret",
          label: "Password",
          required: true,
          visibleWhen: { key: "signIn", in: ["password"] },
        },
        {
          key: "token",
          kind: "secret",
          label: "Token",
          required: true,
          visibleWhen: { key: "signIn", in: ["token"] },
        },
        {
          key: "catalog",
          kind: "listed",
          label: "Catalog",
          multiple: false,
          required: true,
          ...CATALOGS,
        },
        { key: "schema", kind: "listed", label: "Default schema", multiple: false, ...SCHEMAS },
      ],
    },
    {
      controls: [
        {
          key: "tls",
          kind: "choice",
          label: "Encryption (TLS)",
          options: [
            { value: "verify", label: "Encrypted and verified" },
            { value: "require", label: "Encrypted, certificate not checked" },
            { value: "disable", label: "Off (trusted networks only)" },
          ],
          default: "verify",
        },
        {
          key: "caCertificate",
          kind: "secret",
          multiline: true,
          label: "CA certificate (PEM)",
          visibleWhen: { key: "tls", in: ["verify"] },
          advanced: true,
        },
      ],
    },
    {
      controls: [
        READ_LIMIT,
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
  host: string;
  port: number;
  tls: (typeof TLS_MODES)[number];
  ca: string | undefined;
  /** The user statements run as; undefined for the one the token names. */
  user: string | undefined;
  password: string | undefined;
  token: string | undefined;
  catalog: string;
  /** Where a table named without its schema is, in a query written by hand. */
  schema: string | undefined;
  size: number;
  /** The most a statement may read, in bytes. */
  maxReadBytes: number | undefined;
}

/** A name Trino is told in a request's header. */
function headerText(value: string, label: string): string {
  if (!HEADER_TEXT.test(value)) {
    throw invalidSetting(`${label} may hold plain letters, digits, and signs only.`);
  }
  return value;
}

/** Reads and checks a form's value; `choosing` one whose catalog may still be empty. */
function readSettings(config: FormValue, choosing = false): Settings {
  const signIn = choiceSetting(config, "signIn", SIGN_INS, "password");
  const tls = choiceSetting(config, "tls", TLS_MODES, "verify");
  const password = signIn === "password" ? secretSetting(config, "password") : undefined;
  const token = signIn === "token" ? tokenSetting(config, "token", "the token") : undefined;
  const host = requiredText(config, "host", "Enter the host of the Trino server.");
  if (signIn === "password" && password === undefined) {
    throw invalidSetting("Enter the password, or choose to sign in with a user name alone.");
  }
  if (signIn === "token" && (token === undefined || !HEADER_TEXT.test(token))) {
    throw invalidSetting("Enter the token Novi signs in with, as it was issued.");
  }
  if (signIn !== "none" && tls === "disable") {
    throw invalidSetting(
      "Trino takes a password or a token over an encrypted connection only. Choose one, or sign in with a user name alone.",
    );
  }
  const schema = textSetting(config, "schema");
  const catalog = choosing
    ? (textSetting(config, "catalog") ?? "")
    : requiredText(config, "catalog", "Choose the catalog Novi reads.");
  return {
    host,
    port: integerSetting(config, "port", 443, { min: 1, max: 65_535, label: "The port" }),
    tls,
    ca: textSetting(config, "caCertificate"),
    user:
      signIn === "token"
        ? undefined
        : headerText(
            requiredText(config, "user", "Enter the user name Novi signs in with."),
            "The user name",
          ),
    password,
    token,
    catalog: catalog === "" ? "" : headerText(catalog, "The catalog"),
    schema: schema === undefined ? undefined : headerText(schema, "The default schema"),
    size: integerSetting(config, "maxConnections", 5, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
    maxReadBytes: readLimit(config),
  };
}

/** Trino, over its client protocol. */
export function trinoDriver(): Driver {
  return {
    id: "trino",
    displayName: "Trino",
    // Its suites have read a stand-in for its protocol, never a cluster.
    experimental: true,
    form: FORM,
    schemaChoices: SCHEMAS,
    async listChoices(config, context, { list, search, limit, signal }) {
      const connection = new TrinoConnection(readSettings(config, true), context);
      try {
        return await connection.choices(list, { search, limit }, signal);
      } finally {
        await connection.close();
      }
    },
    // A cluster, which every server of an installation shares.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      // Trino's catalogs tell of no keys.
      foreignKeys: false,
      // Trino is asked to cancel the statement and then says that it ended.
      cancellation: "confirmed",
      // No mode of Trino's keeps a session from writing: the account does.
      readOnly: "none",
      binds: true,
      // Session properties bound a statement's time and what it reads; nothing
      // bounds its result, whose pages wait at Trino until they are asked for.
      limits: { time: true, rows: false, bytes: false, read: true },
      billsByRead: false,
      // Schema by schema, each from after the last name read (`catalog.ts`).
      resumesListing: true,
    },
    async connect(config, context) {
      return new TrinoConnection(readSettings(config), context);
    },
  };
}

/** A statement and its values as Trino is sent them; refused where that is longer than Trino takes. */
function withConstants(
  statement: string,
  params: readonly SqlParam[],
  kinds: readonly ParamKind[],
): string {
  const sent =
    params.length === 0
      ? statement
      : `EXECUTE IMMEDIATE ${constant(statement, "text")} USING ${constants(params, kinds).join(", ")}`;
  if (sent.length > QUERY_CHARACTERS) throw tooLong("Trino");
  return sent;
}

class TrinoConnection implements Connection {
  readonly #settings: Settings;
  readonly #context: ConnectContext;
  readonly #client: TrinoClient;
  /** One run for each connection. */
  readonly #runs: PagedRuns;
  /** The password as the `Authorization` header carries it, with the user's name; undefined without one. */
  readonly #basic: string | undefined;
  /** What no message may hold: the password, also as the header carries it, or the token. */
  readonly #secrets: readonly (string | undefined)[];

  constructor(settings: Settings, context: ConnectContext) {
    this.#settings = settings;
    this.#context = context;
    const { host, port, tls, ca, user, password, token, size } = settings;
    const basic =
      password === undefined
        ? undefined
        : Buffer.from(`${user ?? ""}:${password}`, "utf8").toString("base64");
    this.#basic = basic;
    this.#secrets = [password, basic, token];
    this.#client = new TrinoClient(
      {
        host,
        port,
        tls,
        ca,
        user,
        size,
        authorization:
          token !== undefined
            ? `Bearer ${token}`
            : basic === undefined
              ? undefined
              : `Basic ${basic}`,
      },
      context,
    );
    this.#runs = new PagedRuns(size);
  }

  /** Maps a failure to a `NoviError` a person can act on, with the password and token removed. */
  #translate = (error: unknown, statement?: string): unknown => {
    if (this.#client.closed && !(error instanceof NoviError)) {
      return unavailable("This connection to Trino was closed.");
    }
    const { host, port, catalog } = this.#settings;
    return trinoError(error, { host, port, catalog, secrets: this.#secrets }, statement);
  };

  /** The headers of a statement's session: where it reads, in UTC, and within which limits. */
  #session(limits: { timeMs: number; readBytes?: number | undefined; label?: string }) {
    const { catalog, schema, maxReadBytes } = this.#settings;
    const read = Math.min(
      limits.readBytes ?? Number.POSITIVE_INFINITY,
      maxReadBytes ?? Number.POSITIVE_INFINITY,
    );
    const properties = [
      `query_max_run_time=${Math.ceil(limits.timeMs)}ms`,
      ...(Number.isFinite(read) ? [`query_max_scan_physical_bytes=${Math.ceil(read)}B`] : []),
    ];
    return {
      ...(catalog === "" ? {} : { "X-Trino-Catalog": catalog }),
      // Trino takes a schema only of a catalog.
      ...(catalog === "" || schema === undefined ? {} : { "X-Trino-Schema": schema }),
      "X-Trino-Source": "novi",
      ...(limits.label === undefined ? {} : { "X-Trino-Client-Info": limits.label }),
      "X-Trino-Time-Zone": "UTC",
      "X-Trino-Session": properties.join(","),
      "X-Trino-Transaction-Id": "NONE",
      // Times with every digit they are stored with, and their types as they are.
      "X-Trino-Client-Capabilities": "PARAMETRIC_DATETIME",
    };
  }

  /**
   * Every row of a statement of Novi's own (the catalog, the connection
   * test), its values as text; rejects with what went wrong as it came.
   */
  #ask: OwnRows = async (text, params = [], signal) => {
    const statement = new TrinoStatement(this.#client, {
      deadline: Date.now() + OWN_TIMEOUT_MS,
    });
    return ownRows(
      statement,
      () =>
        statement.start(withConstants(text, params, []), this.#session({ timeMs: OWN_TIMEOUT_MS })),
      (row) => {
        const values = rowOf(row).map((value) =>
          value === null || typeof value === "string" ? value : JSON.stringify(value),
        );
        // The server takes the password as it was saved out of what it tells of a listing, and
        // knows no other form of it. No name holds this one but by repeating the header.
        const basic = this.#basic;
        if (basic !== undefined && values.some((value) => value?.includes(basic))) {
          throw new UnreadableAnswer("The catalog repeats what Novi signs in with.");
        }
        return values;
      },
      { signal, limitMs: OWN_TIMEOUT_MS, late: noAnswer },
    );
  };

  /** What `#ask` gives, its failures put in a person's words. */
  #rows: OwnRows = async (text, params, signal) => {
    try {
      return await this.#ask(text, params, signal);
    } catch (error) {
      throw this.#translate(error);
    }
  };

  /** What a listing asks of Trino. Only a statement it ran and failed tells of a table. */
  #own: OwnCatalog = {
    rows: this.#ask,
    failure: (error) =>
      error instanceof TrinoFailure ? tableFailure(this.#translate(error)) : null,
  };

  /** The version the server says it runs; null where what stands before it does not pass the question on. */
  async #version(): Promise<number | null> {
    const signal = AbortSignal.timeout(OWN_TIMEOUT_MS);
    try {
      const { version, starting } = await this.#client.info(signal);
      if (starting) throw unavailable("Trino is starting up. Try again in a moment.");
      return version;
    } catch (error) {
      if (error instanceof TrinoRefusal && error.status < 500) return null;
      if (signal.aborted) throw noAnswer();
      throw this.#translate(error);
    }
  }

  async test(): Promise<{ version: string }> {
    checkSession(this.#context.session, "Trino");
    const version = await this.#version();
    if (version !== null && version < OLDEST) {
      throw unavailable(`This server runs Trino ${version}; Novi needs ${OLDEST} or later.`);
    }
    // With a value and every limit a query runs with, so an account that may set none says so here.
    await this.#rows("SELECT CAST(? AS varchar)", ["novi"]);
    // The catalog is there, and answers.
    await this.#rows("SELECT schema_name FROM information_schema.schemata LIMIT 1");
    return { version: version === null ? "Trino" : `Trino ${version}` };
  }

  /** The first `limit` names a list of the form offers that hold `search`, whatever its case. */
  async choices(
    list: string,
    { search, limit }: { search: string; limit: number },
    signal: AbortSignal,
  ): Promise<FormChoices> {
    if (list === SCHEMAS.list) {
      const found = await schemasHolding(this.#rows, search, limit + 1, signal);
      // One past them says that there are more, and not how many.
      return { choices: found.slice(0, limit), more: found.length > limit ? null : 0 };
    }
    const rows = await this.#rows("SHOW CATALOGS", [], signal);
    const wanted = search.toLowerCase();
    // `system` tells of the cluster itself.
    const found = rows.flatMap(([name]) =>
      typeof name === "string" && name !== "system" && name.toLowerCase().includes(wanted)
        ? [name]
        : [],
    );
    return { choices: found.slice(0, limit), more: Math.max(0, found.length - limit) };
  }

  async *introspect(options: IntrospectOptions = {}): AsyncGenerator<IntrospectedTable[]> {
    try {
      yield* tablesOf(this.#own, this.#settings.catalog, options);
    } catch (error) {
      throw this.#translate(error);
    }
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== SQL_LANGUAGE ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", "Trino runs SQL statements only.");
    }
    checkSession(this.#context.session, "Trino");
    const params = request.params as SqlParam[];
    const kinds = Array.isArray(request.kinds) ? (request.kinds as ParamKind[]) : [];
    const statement = oneRead(request.text, this.#context.syntax(SQL_LANGUAGE));
    const text = withConstants(statement, params, kinds);
    // A place in a statement inside a string is not where the failure is in the text a person wrote.
    const placed = params.length === 0 ? statement : undefined;
    const label = runLabel(options.runId);
    return this.#runs.run(
      options,
      (control) => {
        const limit = control.engineLimit();
        const running = new TrinoStatement(this.#client, {
          room: control.room,
          reportRead: options.reportRead,
          deadline: Date.now() + limit,
        });
        const session = this.#session({ timeMs: limit, readBytes: options.maxReadBytes, label });
        return {
          statement: running,
          start: async () => {
            const described = await running.start(text, session);
            const readers = described.map(valueReader);
            return {
              columns: described.map((column) => ({
                name: column.name,
                databaseType: column.type,
                baseType: trinoBaseType(column.type),
              })),
              valuesOf: (row) => {
                const values = rowOf(row);
                if (values.length !== readers.length) {
                  throw new UnreadableAnswer("A row has not as many values as there are columns.");
                }
                return readers.map((read, index) => read(values[index]));
              },
            };
          },
        };
      },
      (error) => this.#translate(error, placed),
    );
  }

  async close(): Promise<void> {
    // Runs in flight end at once: their pages are closed and their statements
    // stopped, which Trino is given the time to answer before its connections close.
    this.#runs.close();
    await this.#client.close();
  }
}

/** A row's values, its numbers kept as they are written. */
function rowOf(text: string): unknown[] {
  let row: unknown;
  try {
    row = exactNumbers(text);
  } catch {
    throw new UnreadableAnswer("A row is not JSON.");
  }
  if (!Array.isArray(row)) throw new UnreadableAnswer("A row is no list of values.");
  return row;
}

/** The error for a statement of Novi's own Trino did not answer in time. */
const noAnswer = (): NoviError =>
  unavailable(
    "Trino did not answer within a minute. Check the host and port, and that the cluster takes queries.",
  );
