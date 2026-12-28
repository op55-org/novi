import type { Socket } from "node:net";
import { NoviError } from "@novi/core/engine";
import type { Connection, ConnectionConfiguration, Request } from "tedious";
import { errorField, messageOf } from "../../errors.ts";
import { connectChecked } from "../../net.ts";
import { CONFIRMED, unconfirmed } from "../../run-control.ts";
import type { ConnectContext, StopOutcome } from "../../types.ts";
import { readValuesExactly } from "./exact-values.ts";
import { mayGoOnTo, notAllowed, type SqlServerSettings, shownHost } from "./routes.ts";
import type { RowSource } from "./rows.ts";
import { type BoundValue, type DescribedColumn, declarations, type SentColumn } from "./values.ts";

/**
 * One connection to SQL Server: `tedious` speaks TDS over the socket Novi
 * gives it, and this keeps to what the driver needs of it. Statements run
 * one at a time, their values bound (`sp_executesql`).
 *
 * `tedious` opens no connection of its own here. It asks `connector` for
 * each one: the source's own, and one the server sends it on to (Azure SQL
 * Database's redirects, a listener's replicas), where it signs in again with
 * the same name and password. So the second is opened only where the source
 * may be sent (`routes.ts`), and once; and either socket resolved and checked
 * its host. The certificate it checks is held to the host it has reached,
 * the second one's own after a redirect. What else in it reaches the network is
 * never asked for: the lookup of a named instance (UDP 1434), signing in
 * through Microsoft Entra ID, and keys for encrypted columns.
 */

/** How long opening a connection may take: the network, TLS, and signing in, being sent on included. */
export const CONNECT_LIMIT_MS = 15_000;
/** How long undoing what a run left on a connection may take, before the connection is ended. */
export const RESET_LIMIT_MS = 10_000;
/** The most messages of a refused sign-in kept. */
const MOST_SAID = 20;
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
/**
 * The most a statement of Novi's own is read of, a description or a page of
 * the catalog: past what a hundred of the widest tables SQL Server holds
 * need, and no more than Novi may hold for it.
 */
const MOST_OWN_ROWS = 500_000;
export const MOST_OWN_BYTES = 128 * 1024 * 1024;

type Tedious = typeof import("tedious");

let loading: Promise<Tedious> | undefined;

/**
 * The client, loaded with the first connection: with it comes Microsoft's
 * sign-in library, which a server that reads no SQL Server need not hold.
 */
function tedious(): Promise<Tedious> {
  loading ??= import("tedious").then(async (loaded) => {
    await readValuesExactly();
    return (loaded as Tedious & { default?: Tedious }).default ?? loaded;
  });
  return loading;
}

/** An error the server sent: its number and message. */
export interface ServerMessage {
  number: number;
  message: string;
}

/** A connection that could not be opened: why, what the server said of it, and the server it was sent on to, if it was. */
export class ConnectFailure extends Error {
  readonly said: readonly ServerMessage[];
  readonly sentOnTo: Target | null;
  constructor(cause: unknown, said: readonly ServerMessage[], sentOnTo: Target | null = null) {
    super(messageOf(cause), { cause });
    this.said = said;
    this.sentOnTo = sentOnTo;
  }
}

interface Target {
  host: string;
  port: number;
}

/** The errors `tedious` gives a request the server answered, after which the connection goes on. */
const ANSWERED = new Set(["EREQUEST", "ECANCEL", "EPARAM", "UNKNOWN"]);

/** The errors of one thrown: SQL Server may send several for one statement. */
export function errorsOf(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors : [error];
}

/** Told of a statement's columns and rows as they arrive. */
export interface StatementReader {
  /** The columns of a result, as the server sends them: called again where the statement gives a second one. */
  columns(sent: readonly SentColumn[]): void;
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
function targetOf(target: unknown): Target | null {
  if (typeof target !== "object" || target === null) return null;
  const { host, port } = target as { host?: unknown; port?: unknown };
  return typeof host === "string" && typeof port === "number" ? { host, port } : null;
}

const timedOut = () =>
  Object.assign(new Error("The connection took too long."), { code: "ETIMEDOUT" });

/** A socket checked and connected to `host`, or the reason it could not be; given up once `signal` says so. */
function connected(
  context: ConnectContext,
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectChecked(context, host, port);
    const end = (error: Error) => {
      settle();
      socket.destroy();
      reject(error);
    };
    const stopped = () => end(timedOut());
    const open = () => {
      settle();
      resolve(socket);
    };
    const settle = () => {
      signal.removeEventListener("abort", stopped);
      socket.removeListener("connect", open);
      socket.removeListener("error", end);
    };
    socket.once("connect", open);
    socket.once("error", end);
    if (signal.aborted) stopped();
    else signal.addEventListener("abort", stopped, { once: true });
  });
}

/** How long a session waits, in milliseconds, and how much of Novi's own statements it holds. */
export interface SessionLimits {
  /** For a connection to be opened and signed in. */
  connectMs: number;
  /** For the server to confirm that it stopped a statement, before the connection is ended. */
  cancelMs: number;
  /** For what a run left on a connection to be undone, before the connection is ended. */
  resetMs: number;
  /** For the rows of one statement of Novi's own, in bytes. */
  ownBytes: number;
}

/** A value of a row, as `tedious` gives it. */
interface Cell {
  value: unknown;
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
  /** Whether a request ended without the server's word that it had. */
  #lost = false;
  /** The request on the connection, settled however it ends. */
  #running: Promise<void> | null = null;
  #idle: NodeJS.Timeout | undefined;
  /** What is told of a row longer than may be read, while a statement's rows arrive. */
  #watch: { from: number; reader: StatementReader } | null = null;

  readonly #limits: SessionLimits;

  private constructor(
    client: Tedious,
    connection: Connection,
    socket: Socket,
    limits: SessionLimits,
  ) {
    this.#client = client;
    this.#connection = connection;
    this.#socket = socket;
    this.#limits = limits;
    connection.on("end", () => {
      this.#usable = false;
    });
    // A connection lost between statements; one lost during a statement ends the statement too.
    connection.on("error", () => {
      this.#usable = false;
    });
    socket.on("data", () => this.#measure());
  }

  /**
   * Opens a connection and signs in, within `limits.connectMs` in all.
   * Rejects with a refusal of the context's or of the source's own routes,
   * or a `ConnectFailure`.
   */
  static async open(
    settings: SqlServerSettings,
    context: ConnectContext,
    limits: SessionLimits,
  ): Promise<Session> {
    const client = await tedious();
    let socket: Socket | undefined;
    let refusal: NoviError | undefined;
    /** How often the server has sent Novi on, and where it did last, as a message may name it. */
    let sentOn = 0;
    let sentOnTo: Target | null = null;
    const late = new AbortController();
    // Called with where to connect, as `tedious` calls its own.
    const connector = async (...asked: unknown[]): Promise<Socket> => {
      const target = targetOf(asked[0]);
      if (target === null && sentOn > 0) {
        throw new Error("The server sent Novi on to another, and its client did not say where.");
      }
      const { host, port } = target ?? settings;
      if (sentOn > 0) sentOnTo = { host: shownHost(settings, host), port };
      try {
        if (sentOn > 0 && !mayGoOnTo(settings, host)) throw notAllowed(settings, host);
        if (sentOn > 1) throw notAllowed(settings, host, "again");
        socket = await connected(context, host, port, late.signal);
        return socket;
      } catch (error) {
        if (error instanceof NoviError) refusal = error;
        throw error;
      }
    };
    const connection = new client.Connection(configuration(settings, connector, limits));
    const said: ServerMessage[] = [];
    const hear = ({ number, message }: ServerMessage) => {
      if (said.length < MOST_SAID) said.push({ number, message });
    };
    connection.on("errorMessage", hear);
    connection.on("error", () => undefined);
    (connection as NodeJS.EventEmitter).on("rerouting", () => {
      sentOn++;
    });
    // One limit for all of it: `tedious` begins its own again where it is sent on.
    const timer = setTimeout(() => {
      late.abort();
      connection.close();
    }, limits.connectMs);
    try {
      await new Promise<void>((resolve, reject) => {
        connection.connect((error) => {
          if (!error) resolve();
          else if (refusal !== undefined) reject(refusal);
          else reject(new ConnectFailure(late.signal.aborted ? timedOut() : error, said, sentOnTo));
        });
      });
    } catch (error) {
      connection.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    connection.removeListener("errorMessage", hear);
    if (socket === undefined) {
      connection.close();
      throw new Error("tedious opened a connection without asking Novi for its socket.");
    }
    return new Session(client, connection, socket, limits);
  }

  /** Whether the connection may take another statement. */
  get usable(): boolean {
    return this.#usable;
  }

  /** Runs a batch of Novi's own that gives no rows: settings, and the transaction around a run. */
  batch(text: string): Promise<void> {
    return this.#send(text, (request) => this.#connection.execSqlBatch(request)).done;
  }

  /** Runs a statement of Novi's own with its values bound, and gives its rows. */
  async ask(text: string, values: readonly BoundValue[] = []): Promise<unknown[][]> {
    return this.#gather(text, (request) => {
      this.#bind(request, values);
      this.#connection.execSql(request);
    });
  }

  /** What columns a statement gives, without running it. */
  async describe(text: string, values: readonly BoundValue[]): Promise<DescribedColumn[]> {
    const { NVarChar } = this.#client.TYPES;
    let names: string[] = [];
    const rows = await this.#gather(
      "sys.sp_describe_first_result_set",
      (request) => {
        request.addParameter("tsql", NVarChar, text);
        if (values.length > 0) request.addParameter("params", NVarChar, declarations(values));
        this.#connection.callProcedure(request);
      },
      (columns) => {
        names = columns.map(({ colName }) => colName);
      },
    );
    const at = (row: readonly unknown[], name: string): unknown => row[names.indexOf(name)];
    const words = (row: readonly unknown[], name: string) => {
      const value = at(row, name);
      return typeof value === "string" ? value : null;
    };
    return rows
      .filter((row) => at(row, "is_hidden") !== true)
      .map((row) => ({
        name: words(row, "name"),
        systemType: words(row, "system_type_name"),
        collation: words(row, "collation_name"),
        userType: words(row, "user_type_name"),
      }));
  }

  /** The rows of a statement of Novi's own, all of them; refused, and the statement stopped, past what one may hold. */
  async #gather(
    text: string,
    send: (request: Request) => void,
    columns?: (sent: readonly SentColumn[]) => void,
  ): Promise<unknown[][]> {
    const rows: unknown[][] = [];
    let bytes = 0;
    let past = false;
    const { done } = this.#send(text, (request) => {
      if (columns !== undefined) {
        request.on("columnMetadata", (sent) => columns(sent as unknown as SentColumn[]));
      }
      request.on("row", (cells: Cell[]) => {
        if (past) return;
        const row = taken(cells);
        for (const value of row) bytes += heldBytes(value);
        rows.push(row);
        if (rows.length <= MOST_OWN_ROWS && bytes <= this.#limits.ownBytes) return;
        past = true;
        rows.length = 0;
        this.#connection.cancel();
      });
      send(request);
    });
    try {
      await done;
    } catch (error) {
      if (!past) throw error;
    }
    if (past) {
      throw new NoviError(
        "unsupported",
        "The database describes more tables and columns at once than Novi reads. Choose fewer schemas in the data source's settings.",
      );
    }
    return rows;
  }

  /** Runs a statement and tells `reader` of its columns and rows. */
  start(text: string, values: readonly BoundValue[], reader: StatementReader): Statement {
    const { request, done } = this.#send(text, (sent) => {
      this.#bind(sent, values);
      sent.on("columnMetadata", (columns) => {
        this.#watch = { from: this.#socket.bytesRead, reader };
        reader.columns(columns as unknown as SentColumn[]);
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
        // Anything but the server's answer leaves the connection where nothing more can be asked of
        // it, and nobody knows whether the server goes on with what it was asked.
        if (!errorsOf(error).every((each) => ANSWERED.has(String(errorField(each, "code"))))) {
          this.#usable = false;
          this.#lost = true;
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

  /** Whether a request on the connection ended without the server's word: it may go on there. */
  get lost(): boolean {
    return this.#lost;
  }

  /**
   * Stops the statement under way: the server is told on the same
   * connection (TDS's attention signal) and answers once it has, after
   * which the connection goes on. Only that answer confirms it: not a
   * connection that was lost, before the stop or after, and not one ended
   * because the server did not answer in time.
   */
  async stop(): Promise<StopOutcome> {
    const running = this.#running;
    if (running !== null) {
      this.#connection.cancel();
      await running;
    }
    return this.#lost
      ? unconfirmed(
          "The connection ended before the database said it had stopped the statement, so Novi waited as long as the statement was allowed to run.",
        )
      : CONFIRMED;
  }

  /**
   * Undoes what a run's session holds, so that nothing of it reaches the
   * next: its transaction, and its settings (`sp_reset_connection`, as the
   * protocol's own reset asks for). Whether the connection may be used
   * again: one not known to be clean in time is ended.
   */
  async reset(): Promise<boolean> {
    if (!this.#usable) return false;
    const timer = setTimeout(() => this.close(), this.#limits.resetMs);
    try {
      await this.batch("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION");
      await new Promise<void>((resolve, reject) => {
        this.#connection.reset((error) => (error ? reject(error) : resolve()));
      });
      return this.#usable;
    } catch {
      this.close();
      return false;
    } finally {
      clearTimeout(timer);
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

/** About how many bytes a value of Novi's own statements holds in memory. */
function heldBytes(value: unknown): number {
  if (typeof value === "string") return 16 + 2 * value.length;
  return value instanceof Uint8Array ? 16 + value.byteLength : 16;
}

/** The options of a connection. */
function configuration(
  settings: SqlServerSettings,
  connector: () => Promise<Socket>,
  limits: SessionLimits,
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
      connectTimeout: limits.connectMs,
      cancelTimeout: limits.cancelMs,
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
