import type { Socket } from "node:net";
import { NoviError } from "@novi/core/engine";
import type { Connection, ConnectionConfiguration, Request } from "tedious";
import { errorField, messageOf } from "../../errors.ts";
import { connectChecked } from "../../net.ts";
import { CONFIRMED, unconfirmed } from "../../run-control.ts";
import type { ConnectContext, StopOutcome } from "../../types.ts";
import type { ServerSettings } from "../server-settings.ts";
import type { RowSource } from "./rows.ts";
import {
  type BoundValue,
  type DescribedColumn,
  declarations,
  RETYPED_PARAMS,
  RETYPED_TEXT,
} from "./values.ts";

/**
 * One connection to SQL Server: `tedious` speaks TDS over the socket Novi
 * gives it, and this keeps to what the driver needs of it. Statements run
 * one at a time, their values bound (`sp_executesql`).
 *
 * `tedious` opens no connection of its own here. It asks `connector` for
 * each one, the first and any the server sends it on to (Azure SQL
 * Database's redirects, a listener's replicas), and is given a socket that
 * resolved and checked its host. What else in it reaches the network is
 * never asked for: the lookup of a named instance (UDP 1434), signing in
 * through Microsoft Entra ID, and keys for encrypted columns.
 */

/** How long opening a connection may take: the network, TLS, and signing in. */
const CONNECT_LIMIT_MS = 15_000;
/** How long the server may take to confirm it stopped a statement, before the connection is ended. */
export const CANCEL_LIMIT_MS = 15_000;
/** The size of a message's packets, as Microsoft's own clients ask for. */
const PACKET_BYTES = 8_000;
/**
 * What may arrive of one row beyond what the run may take of it, before
 * the row is not read on: what `tedious` and the sockets buffer, and the
 * other columns of a row whose long values the server cut.
 */
const BUFFERED_BYTES = 1024 * 1024;

type Tedious = typeof import("tedious");

let loading: Promise<Tedious> | undefined;

/**
 * The client, loaded with the first connection: with it comes Microsoft's
 * sign-in library, which a server that reads no SQL Server need not hold.
 */
function tedious(): Promise<Tedious> {
  loading ??= import("tedious").then(
    (loaded) => (loaded as Tedious & { default?: Tedious }).default ?? loaded,
  );
  return loading;
}

/** An error the server sent: its number and message. */
export interface ServerMessage {
  number: number;
  message: string;
}

/** A connection that could not be opened: why, and what the server said of it. */
export class ConnectFailure extends Error {
  readonly said: readonly ServerMessage[];
  constructor(cause: unknown, said: readonly ServerMessage[]) {
    super(messageOf(cause), { cause });
    this.said = said;
  }
}

/** The errors `tedious` gives a request the server answered, after which the connection goes on. */
const ANSWERED = new Set(["EREQUEST", "ECANCEL", "EPARAM", "UNKNOWN"]);

/** The errors of one thrown: SQL Server may send several for one statement. */
export function errorsOf(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors : [error];
}

/** Told of a statement's columns and rows as they arrive. */
export interface StatementReader {
  /** The columns of a result: called again where the statement gives a second one. */
  columns(count: number): void;
  row(values: readonly unknown[]): void;
  /** The most bytes one row may arrive in; past them, and what is buffered, `tooLong` is told, once. */
  rowLimit(): number;
  tooLong(bytes: number): void;
}

/** A statement under way. */
export interface Statement extends RowSource {
  /** Settles when the server has said it ended, or with the error it ended with. */
  done: Promise<void>;
}

/** The host and port `tedious` asks for, or none where it stops saying. */
function targetOf(target: unknown): { host: string; port: number } | null {
  if (typeof target !== "object" || target === null) return null;
  const { host, port } = target as { host?: unknown; port?: unknown };
  return typeof host === "string" && typeof port === "number" ? { host, port } : null;
}

/** A socket checked and connected to `host`, or the reason it could not be. */
function connected(
  context: ConnectContext,
  host: string,
  port: number,
  signal: AbortSignal | null,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectChecked(context, host, port);
    const end = (error: Error) => {
      settle();
      socket.destroy();
      reject(error);
    };
    const late = setTimeout(
      () => end(Object.assign(new Error("The connection timed out."), { code: "ETIMEDOUT" })),
      CONNECT_LIMIT_MS,
    );
    const stopped = () =>
      end(Object.assign(new Error("The connection was given up."), { code: "ETIMEDOUT" }));
    const open = () => {
      settle();
      resolve(socket);
    };
    const settle = () => {
      clearTimeout(late);
      signal?.removeEventListener("abort", stopped);
      socket.removeListener("connect", open);
      socket.removeListener("error", end);
    };
    socket.once("connect", open);
    socket.once("error", end);
    if (signal?.aborted) stopped();
    else signal?.addEventListener("abort", stopped, { once: true });
  });
}

/** A value of a row, as `tedious` gives it. */
interface Cell {
  value: unknown;
  metadata: { colName: string };
}

/**
 * A row's values, let go of by `tedious`: paused, it keeps the last row it
 * handed over until it is resumed, its text at two bytes a character, and
 * nothing would count that.
 */
function taken(cells: Cell[]): unknown[] {
  return cells.map((cell) => {
    const { value } = cell;
    cell.value = null;
    return value;
  });
}

/** A connection, signed in, that runs one statement at a time. */
export class Session {
  readonly #connection: Connection;
  readonly #client: Tedious;
  /** The socket under the connection, whose bytes are counted against a row's limit. */
  readonly #socket: Socket;
  #usable = true;
  /** The request on the connection, settled however it ends. */
  #running: Promise<void> | null = null;
  #idle: NodeJS.Timeout | undefined;
  /** What is told of a row longer than may be read, while a statement's rows arrive. */
  #watch: { from: number; reader: StatementReader } | null = null;

  private constructor(client: Tedious, connection: Connection, socket: Socket) {
    this.#client = client;
    this.#connection = connection;
    this.#socket = socket;
    connection.on("end", () => {
      this.#usable = false;
    });
    // A connection lost between statements; one lost during a statement ends the statement too.
    connection.on("error", () => {
      this.#usable = false;
    });
    socket.on("data", () => this.#measure());
  }

  /** Opens a connection and signs in. Rejects with the context's refusal, or a `ConnectFailure`. */
  static async open(
    settings: ServerSettings,
    context: ConnectContext,
    cancelLimitMs = CANCEL_LIMIT_MS,
  ): Promise<Session> {
    const client = await tedious();
    let socket: Socket | undefined;
    let refusal: NoviError | undefined;
    let sentOn = false;
    // Called with where to connect and a signal to give up on, as `tedious` calls its own.
    const connector = async (...asked: unknown[]): Promise<Socket> => {
      const target = targetOf(asked[0]);
      if (target === null && sentOn) {
        throw new Error("The server sent Novi on to another, and its client did not say where.");
      }
      const { host, port } = target ?? settings;
      const signal = asked[2] instanceof AbortSignal ? asked[2] : null;
      try {
        socket = await connected(context, host, port, signal);
        return socket;
      } catch (error) {
        if (error instanceof NoviError) refusal = error;
        throw error;
      }
    };
    const connection = new client.Connection(configuration(settings, connector, cancelLimitMs));
    const said: ServerMessage[] = [];
    const hear = (message: ServerMessage) => {
      said.push({ number: message.number, message: message.message });
    };
    connection.on("errorMessage", hear);
    connection.on("error", () => undefined);
    (connection as NodeJS.EventEmitter).on("rerouting", () => {
      sentOn = true;
    });
    await new Promise<void>((resolve, reject) => {
      connection.connect((error) => {
        if (!error) resolve();
        else reject(refusal ?? new ConnectFailure(error, said));
      });
    });
    connection.removeListener("errorMessage", hear);
    if (socket === undefined) {
      connection.close();
      throw new Error("tedious opened a connection without asking Novi for its socket.");
    }
    return new Session(client, connection, socket);
  }

  /** Whether the connection may take another statement. */
  get usable(): boolean {
    return this.#usable;
  }

  /** Runs a batch of Novi's own that gives no rows: settings, and the transaction around a run. */
  batch(text: string): Promise<void> {
    return this.#send(text, (request) => this.#connection.execSqlBatch(request)).done;
  }

  /** Runs a statement of Novi's own with its values bound, and gives its few rows. */
  async ask(text: string, values: readonly BoundValue[] = []): Promise<unknown[][]> {
    const rows: unknown[][] = [];
    await this.#send(text, (request) => {
      this.#bind(request, values);
      request.on("row", (cells: Cell[]) => rows.push(cells.map(({ value }) => value)));
      this.#connection.execSql(request);
    }).done;
    return rows;
  }

  /** What columns a statement gives, without running it. */
  async describe(text: string, values: readonly BoundValue[]): Promise<DescribedColumn[]> {
    const { NVarChar } = this.#client.TYPES;
    const columns: DescribedColumn[] = [];
    await this.#send("sys.sp_describe_first_result_set", (request) => {
      request.addParameter("tsql", NVarChar, text);
      if (values.length > 0) request.addParameter("params", NVarChar, declarations(values));
      request.on("row", (cells: Cell[]) => {
        const row = new Map(cells.map(({ value, metadata }) => [metadata.colName, value]));
        const words = (key: string) => {
          const value = row.get(key);
          return typeof value === "string" ? value : null;
        };
        if (row.get("is_hidden") === true) return;
        columns.push({
          name: words("name"),
          systemType: words("system_type_name"),
          collation: words("collation_name"),
          userSchema: words("user_type_schema"),
          userType: words("user_type_name"),
        });
      });
      this.#connection.callProcedure(request);
    }).done;
    return columns;
  }

  /**
   * Runs a statement and tells `reader` of its rows. With `retyped`, a
   * statement that runs this one and has its columns sent in other types
   * (`retypedStatement`), which finds it bound beside its values.
   */
  start(
    text: string,
    values: readonly BoundValue[],
    retyped: string | null,
    reader: StatementReader,
  ): Statement {
    const { NVarChar } = this.#client.TYPES;
    const { request, done } = this.#send(retyped ?? text, (sent) => {
      if (retyped !== null) {
        sent.addParameter(RETYPED_TEXT, NVarChar, text);
        if (values.length > 0) sent.addParameter(RETYPED_PARAMS, NVarChar, declarations(values));
      }
      this.#bind(sent, values);
      sent.on("columnMetadata", (columns) => {
        this.#watch = { from: this.#socket.bytesRead, reader };
        reader.columns(Object.keys(columns).length);
      });
      sent.on("row", (cells: Cell[]) => {
        this.#watch = { from: this.#socket.bytesRead, reader };
        reader.row(taken(cells));
      });
      this.#connection.execSql(sent);
    });
    return {
      done: done.finally(() => {
        this.#watch = null;
      }),
      pause: () => request.pause(),
      resume: () => request.resume(),
    };
  }

  #bind(request: Request, values: readonly BoundValue[]): void {
    values.forEach(({ type, value, length }, index) => {
      request.addParameter(
        `p${index + 1}`,
        this.#client.TYPES[type],
        value,
        length === undefined ? {} : { length },
      );
    });
  }

  /** Makes a request of `text` (a statement, or a procedure's name), has `send` send it, and says how it ended. */
  #send(text: string, send: (request: Request) => void): { request: Request; done: Promise<void> } {
    let ended: (error: Error | null | undefined) => void = () => undefined;
    const done = new Promise<void>((resolve, reject) => {
      ended = (error) => {
        if (!error) {
          resolve();
          return;
        }
        // Anything but the server's answer leaves the connection where nothing more can be asked of it.
        if (!errorsOf(error).every((each) => ANSWERED.has(String(errorField(each, "code"))))) {
          this.#usable = false;
        }
        reject(error);
      };
    });
    const settled = done.then(
      () => undefined,
      () => undefined,
    );
    this.#running = settled;
    void settled.then(() => {
      if (this.#running === settled) this.#running = null;
    });
    const request = new this.#client.Request(text, (error) => ended(error));
    try {
      send(request);
    } catch (error) {
      ended(error instanceof Error ? error : new Error(messageOf(error)));
    }
    return { request, done };
  }

  /** Tells the reader of a row that has brought more than it may take, once. */
  #measure(): void {
    const watch = this.#watch;
    if (watch === null) return;
    const bytes = this.#socket.bytesRead - watch.from;
    if (bytes <= watch.reader.rowLimit() + BUFFERED_BYTES) return;
    this.#watch = null;
    watch.reader.tooLong(bytes);
  }

  /**
   * Stops the statement under way: the server is told on the same
   * connection (TDS's attention signal) and answers once it has, after
   * which the connection goes on. Not confirmed where the connection was
   * lost, or the server did not answer in time and it was ended.
   */
  async stop(): Promise<StopOutcome> {
    const running = this.#running;
    if (running === null) return CONFIRMED;
    this.#connection.cancel();
    await running;
    return this.#usable
      ? CONFIRMED
      : unconfirmed(
          "The connection ended before the database said it had stopped the statement, so Novi waited as long as the statement was allowed to run.",
        );
  }

  /**
   * Undoes what a run's session holds, so that nothing of it reaches the
   * next: its transaction, and its settings (`sp_reset_connection`, as the
   * protocol's own reset asks for). Whether the connection may be used
   * again.
   */
  async reset(): Promise<boolean> {
    if (!this.#usable) return false;
    try {
      await this.batch("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION");
      await new Promise<void>((resolve, reject) => {
        this.#connection.reset((error) => (error ? reject(error) : resolve()));
      });
      return this.#usable;
    } catch {
      return false;
    }
  }

  /** Ends the connection where nothing uses it for `ms`, until `wake`. */
  rest(ms: number): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.close(), ms);
    this.#idle.unref();
  }

  /** Whether the connection is still there, taken up from its rest. */
  wake(): boolean {
    clearTimeout(this.#idle);
    return this.#usable;
  }

  close(): void {
    clearTimeout(this.#idle);
    this.#usable = false;
    this.#connection.close();
  }
}

/** The options of a connection. */
function configuration(
  settings: ServerSettings,
  connector: () => Promise<Socket>,
  cancelLimitMs: number,
): ConnectionConfiguration {
  return {
    server: settings.host,
    authentication: {
      type: "default",
      options: {
        userName: settings.user,
        ...(settings.password === undefined ? {} : { password: settings.password }),
      },
    },
    options: {
      connector,
      port: settings.port,
      database: settings.database,
      appName: "Novi",
      // Where the data has a copy that only reads, a listener or Azure sends Novi to it.
      readOnlyIntent: true,
      // Signing in included: the form offers no connection that is not (`FORM_OPTIONS`).
      encrypt: true,
      trustServerCertificate: settings.tls === "require",
      cryptoCredentialsDetails: settings.ca === undefined ? {} : { ca: settings.ca },
      packetSize: PACKET_BYTES,
      connectTimeout: CONNECT_LIMIT_MS,
      cancelTimeout: cancelLimitMs,
      // A run's own limit stops its statement (`RunControl`).
      requestTimeout: 0,
      // A failure is the person's to see, not to be tried again behind their back.
      maxRetriesOnTransientErrors: 0,
      useUTC: true,
      lowerCaseGuids: true,
      useColumnNames: false,
    },
  };
}
