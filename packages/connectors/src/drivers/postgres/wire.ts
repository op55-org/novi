import { NoviError, SQL_LANGUAGE } from "@novi/core";
import pg from "pg";
import Cursor from "pg-cursor";
import { BATCH_BYTES, ByteMeter, droppedRow, rowBytes } from "../../batch-bytes.ts";
import {
  errorField,
  messageOf,
  multipleStatements,
  networkMessage,
  notReadOnly,
  queryFailed,
  resourcesExhausted,
  TLS_REFUSED,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
import { fileColumn } from "../../file-text.ts";
import { checkedSocket, connectChecked } from "../../net.ts";
import {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  LONGEST_WAIT_MS,
  RunControl,
  runLabel,
  unconfirmed,
  untilStopped,
  waitedOut,
} from "../../run-control.ts";
import { checkStatement, checkWholeText } from "../../statement-gate.ts";
import type {
  ConnectContext,
  DriverValue,
  FileRows,
  RunColumn,
  RunHandle,
  RunOptions,
  RunRead,
  RunRequest,
  SqlParam,
  StopOutcome,
} from "../../types.ts";
import { type ServerSettings, tlsOptions } from "../server-settings.ts";
import { type CsvColumn, type CsvKind, CsvRows, type WrittenRows } from "./csv-rows.ts";
import { type OversizeRow, type RowGate, rowGate } from "./row-gate.ts";

/**
 * What engines that speak PostgreSQL's protocol share, through `pg`: a pool
 * whose sockets reach only checked addresses, runs of one statement read
 * through a cursor inside a read-only transaction that is rolled back,
 * cancel requests, and the protocol's errors. Each engine says what differs
 * (`WireEngine`); its driver adds the catalog.
 */

const BATCH_SIZE = 2000;
/** Rows of the first read, before the rows' size is known, where the types do not bound it. */
const FIRST_READ = 64;
/**
 * About how many bytes of rows one read asks for, by the columns' declared
 * sizes (`WireEngine.rowBytes`); a read asks for at least one row. This
 * sizes reads, to spare round trips; what the client holds is bounded by
 * the run's room through the row gate (`row-gate.ts`), whatever the types
 * declare: a row the room has no space for waits at the server.
 */
const FETCH_BYTES = 4 * BATCH_BYTES;
/** How long the cancel request's own connection may take. */
const CANCEL_CONNECT_MS = 5000;
/**
 * How long past its own time limit for the statement an engine that is
 * waited for (`WireEngine.cancelGraceMs`) may take to say that it ended.
 */
const LAST_WORD_MS = 5000;
/** The longest time limit the engines take for a statement, in milliseconds; a run without one gets it. */
const LONGEST_LIMIT_MS = 2_147_483_647;
/** How long opening a connection may take, signing in included. */
const CONNECT_TIMEOUT_MS = 15_000;
/**
 * How long a test or a read of the catalog waits for a free connection.
 * A run waits for one as long as its own time limit allows.
 */
const POOL_WAIT_MS = 15_000;
/**
 * How long, after a statement ended, the engine's record of it is asked for
 * what it read (`WireEngine.recordedRead`), and the time limit of each ask.
 */
const RECORD_WAIT_MS = 15_000;
const RECORD_ASK_MS = 10_000;

/** What differs between engines that speak PostgreSQL's protocol. */
export interface WireEngine {
  /** The engine's name, in messages ("PostgreSQL"). */
  displayName: string;
  /** Leading keywords of statements that only read. */
  reads: ReadonlySet<string>;
  /** The parser for a value of type `oid` in text format. */
  parser(oid: number): (value: string) => unknown;
  /**
   * What the text of a value of type `oid` is in a CSV (`CsvRows`), or
   * undefined where only the value read from it says. Absent for an engine
   * whose text for these types is not PostgreSQL's: its rows are always
   * read as values.
   */
  csv?: ((oid: number) => CsvKind | undefined) | undefined;
  /** A result column's type, by its type's OID. */
  column(oid: number): Pick<RunColumn, "databaseType" | "baseType">;
  /**
   * What every run sets first, sent as one message: `BEGIN READ ONLY` and
   * `SET LOCAL`s, so `ROLLBACK` undoes them. `timeoutMs` is the engine's own
   * time limit for the statement; `label` names the run (see `runLabel`).
   */
  preamble(timeoutMs: number, label: string): string;
  /**
   * Statements that, after `ROLLBACK`, reset what a rollback keeps, before
   * a client is used again (PostgreSQL's `DISCARD ALL`).
   */
  reset: readonly string[];
  /**
   * The engine's own errors, read before the protocol's common ones; a
   * `NoviError`, or undefined to fall through to those.
   */
  translate?: ((error: unknown, settings: ServerSettings) => NoviError | undefined) | undefined;
  /**
   * After a cancel request, how long to wait for the statement to fail as
   * cancelled before destroying its connection; null to wait for the
   * engine, which ends the statement at its own time limit at the latest,
   * and `LAST_WORD_MS` more. A destroyed connection's statement may go on
   * in the engine until its limit.
   */
  cancelGraceMs: number | null;
  /**
   * About how many bytes one row of these columns takes as text, from their
   * declared sizes; absent where types declare none. Given, the first read
   * asks for one row and each read for about `FETCH_BYTES` by this size. It
   * sizes reads only: a declared size may be wrong (an expression's text
   * without a length), and the row gate bounds what is held.
   */
  rowBytes?: ((fields: readonly pg.FieldDef[]) => number) | undefined;
  /**
   * What the statement labelled `label` read, from the engine's record of
   * it, for an engine that records that only once a statement has ended:
   * the totals once the record says it ended, null before. Asked on a
   * client of the pool after the run's statement has ended, however it
   * ended. Absent where the engine does not say.
   */
  recordedRead?: ((client: pg.PoolClient, label: string) => Promise<RunRead | null>) | undefined;
}

function readCursor(cursor: Cursor, rows: number): Promise<Rows> {
  return new Promise((resolve, reject) => {
    cursor.read(rows, (error, read, result) => {
      if (error) {
        reject(error);
        return;
      }
      // The cursor's result keeps a read's rows until its next read. They are the run's from
      // here: counted in its room while they wait, and let go as they are handed over.
      result.rows = [];
      resolve({ rows: read as unknown[][], fields: result.fields });
    });
  });
}

/** Rows of a read, and the columns it said it has. */
interface Rows {
  rows: unknown[][];
  fields: pg.FieldDef[];
  /** Those written as a CSV's text in their place, none among `rows` then. */
  written?: WrittenRows | undefined;
}

/**
 * The rows `cursor` has of its read in flight, taken from it: it gives a
 * read's rows only once the server has sent them all, and keeps them until
 * then. Those that come after are what the read then gives. The two fields
 * are `pg-cursor`'s own, not its interface: the tests of a read in parts
 * are what says that a newer release still has them.
 */
function rowsSoFar(cursor: Cursor): Rows {
  const read = cursor as unknown as { _rows: unknown[][]; _result: { fields: pg.FieldDef[] } };
  const rows = read._rows;
  read._rows = [];
  return { rows, fields: read._result.fields };
}

/** A client checked out for one run, and how far the run got. */
interface Lease {
  client: pg.PoolClient;
  /** Keeps the client from taking in a row larger than the run may still read. */
  gate: RowGate;
  cursor: Cursor | null;
  /**
   * The statement in flight, if any: the preamble, or a read of the cursor. Nothing else is
   * sent on the client until it has been answered.
   */
  reading: Promise<unknown> | null;
  /** Fails the read in flight with the run's refusal of room for a row that waited for it. */
  refuse: ((error: unknown) => void) | null;
  /**
   * Whether the run was refused room for a row: its statement is stopped
   * as a stopped run's is, and its read goes on with missing values to its
   * end; where that is not the engine's error, its portal stays open, to
   * be closed.
   */
  refused: boolean;
  /** Whether the cursor failed (the server then ended its portal). */
  failed: boolean;
  /** Whether the cursor was read to its end. */
  complete: boolean;
  /** A cancel request on its way; settles with whether it can still arrive (`sendCancel`). */
  cancelling: Promise<boolean> | null;
  /**
   * When the engine's own time limit ends the statement at the latest
   * (epoch milliseconds); null before the statement is sent.
   */
  deadline: number | null;
  /**
   * Whether the connection was cut while the statement ran: the engine did
   * not say it ended, so it may run until `deadline`.
   */
  cut: boolean;
  /**
   * Settles once the client is given back and the statement has ended in
   * the engine: confirmed, or waited out to `deadline` where the connection
   * was cut.
   */
  ended: Promise<StopOutcome>;
  end: (outcome: StopOutcome) => void;
}

const ignore = () => undefined;

/** Why a stop whose connection was cut is not confirmed. */
const CUT =
  "The database did not say the statement stopped before its connection was cut; Novi waited out the statement's own time limit.";

/**
 * A client that gives up opening its connection, signing in included,
 * after `CONNECT_TIMEOUT_MS`. The pool itself sets no such limit, because
 * `pg-pool` would apply it to waiting for a free connection too, and a run
 * may wait for one as long as its own time limit allows.
 */
class TimedClient extends pg.Client {
  constructor(config?: pg.ClientConfig) {
    // The pool keeps the password where a spread does not copy it (not enumerable, so that
    // it is not logged): it is passed on by name.
    super({ ...config, password: config?.password, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    // pg has installed its parser on this stream, before the startup reply.
    const password = typeof config?.password === "string" ? config.password : undefined;
    this.connection.once(config?.ssl ? "sslconnect" : "connect", () => rowGate(this, password));
  }
}

/** One data source's pool of protocol connections, for the engine `engine`. */
export class WirePool {
  readonly #settings: ServerSettings;
  readonly #context: ConnectContext;
  readonly #engine: WireEngine;
  readonly #pool: pg.Pool;
  readonly #types: pg.CustomTypesConfig;
  readonly #where: string;
  /** Clients checked out, so that `close` can end their runs. */
  readonly #leases = new Set<Lease>();
  #closed = false;

  /** A signal belongs to the whole pool. Only a dedicated connection can take its caller's signal. */
  constructor(
    settings: ServerSettings,
    context: ConnectContext,
    engine: WireEngine,
    signal?: AbortSignal,
  ) {
    this.#settings = settings;
    this.#context = context;
    this.#engine = engine;
    this.#where = `${settings.host}:${settings.port}`;
    this.#types = {
      getTypeParser: ((oid: number) => engine.parser(oid)) as pg.CustomTypesConfig["getTypeParser"],
    };
    this.#pool = new pg.Pool({
      Client: TimedClient,
      host: settings.host,
      port: settings.port,
      database: settings.database,
      user: settings.user,
      ...(settings.password === undefined ? {} : { password: settings.password }),
      ssl: tlsOptions(settings),
      max: settings.size,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 0,
      application_name: "Novi",
      keepAlive: true,
      allowExitOnIdle: true,
      types: this.#types,
      // Every new connection resolves and checks the host again.
      stream: () => checkedSocket(context, signal),
    });
    // An idle connection the server closes is dropped by the pool; nothing else to do.
    this.#pool.on("error", ignore);
  }

  /** Maps a failure to a `NoviError` a person can act on, with secrets removed. */
  translate = (error: unknown): unknown => {
    if (error instanceof NoviError) return error;
    const own = this.#engine.translate?.(error, this.#settings);
    if (own !== undefined) return own;
    const secrets = [this.#settings.password];
    const message = messageOf(error);
    const network = networkMessage(error, this.#where);
    if (network !== undefined) return unavailable(network);
    const tls = tlsMessage(error);
    if (tls !== undefined) return unavailable(tls);
    if (/does not support SSL/i.test(message)) return unavailable(TLS_REFUSED);
    if (/timeout expired|timeout exceeded|connection timeout/i.test(message)) {
      return unavailable(
        `Novi could not connect to ${this.#where} in time. Check the host and port, and that a firewall lets Novi's server through.`,
      );
    }
    if (/Connection terminated|connection.*closed/i.test(message)) {
      return unavailable(
        "The connection to the database closed unexpectedly. Try again; if it keeps happening, check the server's logs.",
      );
    }
    const code = errorField(error, "code");
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      switch (code) {
        case "28P01":
        case "28000":
          return unavailable(
            "The database refused the user name or password. Check them, and that this user may connect from Novi's server.",
          );
        case "3D000":
          return unavailable(
            `There is no database named "${this.#settings.database}" on the server. Check the database name.`,
          );
        case "53300":
          return unavailable(
            "The database server has too many connections open. Try again later, or lower the connections other programs use.",
          );
        case "57P03":
          return unavailable(
            "The database server is starting up or shutting down. Try again in a moment.",
          );
        // Said before the connection closes: by a server that stops or restarts, that ends its
        // sessions after another of them crashed, or whose administrator ended this one.
        case "57P01":
        case "57P02":
          return unavailable(
            "The database server ended the connection. It may be restarting: try again in a moment.",
          );
        case "25006":
          return notReadOnly();
        case "57014":
          return new NoviError(
            "query-timeout",
            "The query took longer than allowed and was stopped. Narrow it with filters, or ask an administrator to raise the time limit.",
          );
        case "42601":
          if (/multiple commands/i.test(message)) return multipleStatements();
          break;
        // Insufficient resources: memory, disk, or a limit such as `temp_file_limit` on what a
        // statement's sorts may write. (Too many connections, 53300, is above.)
        case "53000":
        case "53100":
        case "53200":
        case "53400":
          return resourcesExhausted(
            "The query needed more memory or temporary disk than the database server gives it. Narrow it with filters, or ask an administrator to raise the server's limits.",
            message,
            { code, secrets },
          );
        default:
          if (code.startsWith("08")) {
            return unavailable(
              "The connection to the database failed. Try again; if it keeps happening, check the server's logs.",
            );
          }
      }
      // The server's cursor position: characters from 1 into the statement it was sent.
      const at = Number(errorField(error, "position"));
      const failure = queryFailed(message, {
        secrets,
        code,
        ...(Number.isSafeInteger(at) && at >= 1 ? { position: { at, unit: "character" } } : {}),
      });
      if (code === "22021")
        return new NoviError(
          "query-failed",
          "The database found an invalid text encoding. Check the stored text and the data source’s encoding before running the query again.",
          { details: failure.details },
        );
      // A stale type can invalidate a comparison or a collation. These
      // codes can also mean a hand-written expression is ill-typed.
      if (code === "42883" || code === "42804")
        return new NoviError(
          "query-failed",
          "Check the types in this query. If a column changed, ask an administrator to sync this data source and check its links before running the query again.",
          { details: failure.details },
        );
      return failure;
    }
    return unavailable(`Novi could not use the database: ${message}`, secrets);
  };

  /**
   * A client from the pool. A run waits for one until it is stopped; other
   * work waits `POOL_WAIT_MS`, then is told every connection is busy.
   */
  async #acquire(control?: RunControl): Promise<Lease> {
    const connecting = this.#pool.connect();
    let client: pg.PoolClient;
    try {
      client =
        control === undefined
          ? await waitAtMost(connecting, POOL_WAIT_MS, () =>
              unavailable(
                "Every connection to this data source is in use. Try again in a moment, or ask an administrator to raise “Connections at most” for it.",
              ),
            )
          : await untilStopped(connecting, control);
    } catch (error) {
      // A client that arrives after the wait ended goes straight back.
      connecting.then((late) => late.release(), ignore);
      throw this.translate(error);
    }
    // A checked-out client reports socket errors as events; the run sees them as failures.
    client.on("error", ignore);
    let end: (outcome: StopOutcome) => void = ignore;
    const ended = new Promise<StopOutcome>((resolve) => {
      end = resolve;
    });
    const lease: Lease = {
      client,
      gate: rowGate(client),
      cursor: null,
      reading: null,
      refuse: null,
      refused: false,
      failed: false,
      complete: false,
      cancelling: null,
      deadline: null,
      cut: false,
      ended,
      end,
    };
    this.#leases.add(lease);
    return lease;
  }

  /** Gives back a client nothing was sent on. */
  #giveBack(lease: Lease): void {
    lease.gate.unwatch();
    lease.client.off("error", ignore);
    lease.client.release();
    this.#leases.delete(lease);
    lease.end(CONFIRMED);
  }

  /**
   * Gives a client back clean: the cursor closed, the transaction rolled back
   * (which undoes every `SET LOCAL`), and the engine's reset for what a
   * rollback keeps. A client that cannot be cleaned is destroyed.
   */
  async #finish(lease: Lease): Promise<void> {
    const { client } = lease;
    // Takes effect once the read in flight, if there is one, has ended: its rows are still kept out.
    lease.gate.unwatch();
    try {
      // A statement still in flight (the run was stopped) ends once the cancel
      // request or the grace timer has acted; a failed read leaves no portal.
      // Until it has, the client is sent nothing else.
      if (lease.reading !== null) {
        await lease.reading.then(ignore, (error: unknown) => {
          lease.failed = true;
          // Only the engine's own error says the statement ended there.
          if (!fromServer(error)) lease.cut = true;
        });
        lease.reading = null;
      }
      // The server signals the backend before it closes the cancel request's
      // connection; waiting for that means the cancel cannot land on a later
      // statement (an idle backend ignores it). One that may still arrive
      // would stop the next run's: the client is not used again.
      if (await lease.cancelling) throw new Error("A cancel request may still arrive.");
      if (lease.cursor !== null && !lease.complete && !lease.failed) {
        await withTimeout(lease.cursor.close(), 5000);
      }
      await withTimeout(client.query("ROLLBACK"), 5000);
      for (const statement of this.#engine.reset) {
        await withTimeout(client.query(statement), 5000);
      }
      client.off("error", ignore);
      client.release();
    } catch {
      client.off("error", ignore);
      client.release(true);
    } finally {
      // The cursor keeps its last read's rows (`pg-cursor`'s result).
      lease.cursor = null;
      this.#leases.delete(lease);
      // A statement whose connection was cut is not known to have ended
      // before the engine's own time limit for it has passed.
      if (lease.cut && lease.deadline !== null) {
        void waitedOut(lease.deadline, unconfirmed(CUT)).then(lease.end);
      } else {
        lease.end(CONFIRMED);
      }
    }
  }

  /**
   * Stops the statement on `lease`: a cancel request through the protocol,
   * on a connection of its own (not one of the pool's), and, where the
   * engine says so, the connection destroyed if the statement is still
   * running after a grace period. Between statements nothing runs in the
   * database, so nothing is sent: the run is simply released.
   */
  #stop(lease: Lease): void {
    if (lease.reading === null) return;
    // A row waiting for room would keep the server from hearing the cancel: its rows go on as missing.
    lease.gate.drain();
    const { client } = lease;
    const ids = client as unknown as { processID?: unknown; secretKey?: unknown };
    if (typeof ids.processID === "number" && typeof ids.secretKey === "number") {
      lease.cancelling = sendCancel(this.#context, this.#settings, ids.processID, ids.secretKey);
    }
    const now = Date.now();
    const grace =
      this.#engine.cancelGraceMs ?? Math.max(0, (lease.deadline ?? now) - now) + LAST_WORD_MS;
    const timer = setTimeout(
      () => {
        lease.cut = true;
        client.connection.stream.destroy();
      },
      Math.min(grace, LONGEST_WAIT_MS),
    );
    timer.unref();
    // It would keep the lease and its client until then.
    const answered = () => clearTimeout(timer);
    lease.reading.then(answered, answered);
  }

  /**
   * Runs `work` on a client inside the engine's preamble (a read-only
   * transaction, a time limit of `timeoutMs`), and gives the client back.
   * Failures are translated.
   */
  async session<T>(timeoutMs: number, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const lease = await this.#acquire();
    try {
      await lease.client.query(this.#engine.preamble(timeoutMs, "Novi"));
      return await work(lease.client);
    } catch (error) {
      throw this.translate(error);
    } finally {
      await this.#finish(lease);
    }
  }

  /** Runs one statement through a cursor, as `Connection.run` says. */
  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    const engine = this.#engine;
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params)
    ) {
      throw new NoviError("unsupported", `${engine.displayName} runs SQL statements only.`);
    }
    const text = request.text;
    const params = request.params as SqlParam[];
    checkWholeText(text);
    checkStatement(text, { syntax: this.#context.syntax(SQL_LANGUAGE), reads: engine.reads });
    const label = runLabel(options.runId);
    const control = new RunControl(options);
    let lease: Lease;
    try {
      // A connection with the run's first room, or neither: nothing is sent before both.
      lease = await control.leased(
        () => this.#acquire(control),
        (unused) => this.#giveBack(unused),
      );
    } catch (error) {
      control.dispose();
      throw control.settle(error);
    }
    // A stopped run keeps its place until its statement has ended in the engine.
    control.onStop(() => {
      this.#stop(lease);
      options.lingering?.(lease.ended);
    });
    // What the statement read, once it has ended, where the engine records it.
    const recorded = engine.recordedRead;
    const report = options.reportRead;
    if (recorded !== undefined && report !== undefined) {
      void lease.ended.then(() => {
        if (lease.deadline !== null) void this.#reportRecorded(label, recorded, report);
      });
    }
    let first: Rows;
    // Reads are sized from the rows read so far, so a batch holds about
    // BATCH_BYTES; rows a read brought beyond a batch wait for the next,
    // counted in the run's room.
    const { room } = control;
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);
    const sizes = { rows: 0, bytes: 0 };
    const pending: DriverValue[][] = [];
    /** Each pending row's bytes, as counted in the room (`rowBytes`): measured once. */
    const pendingSizes: number[] = [];
    /** Bytes of `pending`, as counted in the room. */
    let pendingBytes = 0;
    /** Lets go of the rows the run has and hands over no more, and of what they take of its room. */
    const letGo = () => {
      room.take(-pendingBytes - lease.gate.settle());
      pending.length = 0;
      pendingSizes.length = 0;
      pendingBytes = 0;
    };
    const toBatch = (): DriverValue[][] => {
      meter.begin();
      let count = 0;
      while (count < pending.length) {
        const more = meter.add(pending[count] as DriverValue[], pendingSizes[count]);
        count++;
        if (!more) break;
      }
      sizes.rows += count;
      sizes.bytes += meter.batchBytes;
      const batch = pending.splice(0, count);
      pendingSizes.splice(0, count);
      // What the meter counted is what leaves the room as the batch is handed over.
      pendingBytes -= meter.batchBytes;
      return control.counted(batch, meter.batchBytes);
    };
    /** How many values a row has, once the first read has told; the read itself is not kept for it. */
    let width = 0;
    /**
     * Counts the rows of a read, or of a part of it, exactly, in place of
     * what the gate counted as they passed. Past what the room can give at
     * once, they are dropped: the first stands for them, and the rows end
     * there. False where they were.
     */
    const counted = ({ rows, written }: Rows): boolean => {
      const read = rows as DriverValue[][];
      const each = read.map(rowBytes);
      let exact = written?.bytes ?? 0;
      for (const bytes of each) exact += bytes;
      const gated = lease.gate.settle();
      if (room.take(exact - gated)) {
        pending.push(...read);
        pendingSizes.push(...each);
        if (written === undefined) pendingBytes += exact;
        return true;
      }
      room.take(-gated);
      const head = read[0] ?? Array<DriverValue>(width).fill(null);
      droppedRow(head, exact);
      pending.push(head);
      pendingSizes.push(0);
      return false;
    };
    /** Rows a read may bring by the bound of the columns' types; set once they are known. */
    let byTypes = BATCH_SIZE;
    const readSize = () => {
      const average = sizes.rows === 0 ? 0 : sizes.bytes / sizes.rows;
      const byAverage =
        average === 0
          ? BATCH_SIZE
          : Math.max(1, Math.min(BATCH_SIZE, Math.floor(BATCH_BYTES / average)));
      // Within the room, so its rows seldom wait for more.
      const byRoom =
        average === 0 ? BATCH_SIZE : Math.max(1, Math.floor((room.held - room.taken) / average));
      return Math.min(byAverage, byTypes, byRoom);
    };
    // A row the room has no space for waits at the server while the run asks for it.
    const watch = (parted: () => void, csv: CsvRows | null) =>
      lease.gate.watch({
        parted,
        csv,
        limit: meter.rowLimit,
        room,
        blocked: (bytes) => {
          room.ask(bytes).then(
            () => lease.gate.resume(),
            (error: unknown) => {
              lease.refused = true;
              // Stopped at the server, so the rest of its read is not sent to be dropped.
              this.#stop(lease);
              lease.refuse?.(error);
            },
          );
        },
      });
    /** The read in flight, and how many rows it may still bring. */
    let read: { rows: Promise<Rows>; left: number } | null = null;
    /**
     * The rows of a read of up to `count`, or the next part of the one in
     * flight, written by `csv` where it takes them; a refusal of room for a
     * row that waited ends it.
     */
    const readOnce = async (
      cursor: Cursor,
      count: number,
      csv: CsvRows | null = null,
    ): Promise<Rows> => {
      // The read, and the gate, outlast a part of it: they reach its rows through `hand`, let go below.
      let hand: { take(rows: Rows): void; fail(error: unknown): void } | null = null;
      const part = new Promise<Rows>((take, fail) => {
        hand = { take, fail };
      });
      lease.refuse = (error) => hand?.fail(error);
      watch(() => hand?.take(rowsSoFar(cursor)), csv);
      read ??= { rows: readCursor(cursor, count), left: count };
      const reading = read;
      lease.reading = reading.rows;
      reading.rows.then(
        (rows) => {
          read = null;
          hand?.take(rows);
        },
        (error: unknown) => hand?.fail(error),
      );
      try {
        const got = await untilStopped(part, control);
        const text = csv?.end();
        const written = text?.rows ? text : undefined;
        reading.left -= got.rows.length + (written?.rows ?? 0);
        if (read === null) {
          lease.reading = null;
          // A read of fewer rows than asked for reached the portal's end.
          lease.complete = reading.left > 0;
        }
        return { ...got, written };
      } finally {
        hand = null;
        lease.refuse = null;
      }
    };
    const firstRead = engine.rowBytes === undefined ? FIRST_READ : 1;
    try {
      const limit = Math.min(control.engineLimit(), LONGEST_LIMIT_MS);
      // In flight like a read: a stop now gives the client back only once it is answered.
      const opening = lease.client.query(engine.preamble(limit, label));
      lease.reading = opening;
      await untilStopped(opening, control);
      lease.reading = null;
      // No await between this check and the read, so a stop either came
      // before (and this throws) or finds the read in flight (and cancels it).
      control.throwIfStopped();
      const cursor = lease.client.query(
        new Cursor(text, [...params], { rowMode: "array", types: this.#types }),
      );
      lease.cursor = cursor;
      // The engine's limit counts from the statement's start, a little after this.
      lease.deadline = Date.now() + limit;
      first = await readOnce(cursor, firstRead);
      width = first.fields.length;
      markOversize(first.rows, lease.gate.take());
      counted(first);
      const bound = engine.rowBytes?.(first.fields);
      if (bound !== undefined) {
        byTypes = Math.max(1, Math.min(BATCH_SIZE, Math.floor(FETCH_BYTES / Math.max(1, bound))));
      }
    } catch (error) {
      // A read the room refused did not fail: its portal is closed as any left open is.
      if (control.reason === null && !lease.refused) lease.failed = lease.cursor !== null;
      letGo();
      control.dispose();
      const finishing = this.#finish(lease);
      if (control.reason === null) await finishing;
      throw control.settle(this.translate(error));
    }
    const columns: RunColumn[] = first.fields.map((field) => ({
      name: field.name,
      ...engine.column(field.dataTypeID),
    }));
    const { file } = options;
    let csvOf = file === undefined ? null : csvColumns(engine, first.fields, columns, file);
    /** Writes the next part's rows where the run's go into a CSV, for as many as it still takes. */
    const nextCsv = (): CsvRows | null =>
      file === undefined || csvOf === null
        ? null
        : new CsvRows(csvOf, meter, Math.max(0, file.maxRows - sizes.rows));
    const source: BatchSource = {
      read: async () => {
        if (pending.length > 0) return toBatch();
        if (lease.complete || lease.cursor === null) return COMPLETE;
        const size = readSize();
        const csv = nextCsv();
        try {
          const next = await readOnce(lease.cursor, size, csv);
          // The file's other rows are likely as these: they are handed over as rows.
          if (csv?.useless) csvOf = null;
          markOversize(next.rows, lease.gate.take());
          const kept = counted(next);
          if (next.written !== undefined && kept) {
            const { bytes, ...fileText } = next.written;
            sizes.rows += fileText.rows;
            sizes.bytes += bytes;
            return control.counted(Object.assign([], { fileText }), bytes);
          }
          return pending.length === 0 ? COMPLETE : toBatch();
        } catch (error) {
          // The read in flight stays for the release to wait on.
          if (control.reason === null && !lease.refused) lease.failed = true;
          throw error;
        }
      },
      release: () => {
        // A reader that wants no more in the middle of a read leaves the statement running: it is
        // stopped, and accounted for until it has ended, as a stopped run's is.
        const early =
          lease.reading !== null && !lease.failed && !lease.refused && control.reason === null;
        if (early) {
          this.#stop(lease);
          options.lingering?.(lease.ended);
        }
        letGo();
        const finished = this.#finish(lease);
        return early ? Promise.resolve() : finished;
      },
      translate: this.translate,
    };
    return {
      columns,
      batches: new BatchStream(source, control, toBatch()),
      engineId: label,
      readAhead: () => ({
        rows: pending.length,
        bytes: pendingBytes + (lease.reading === null ? 0 : lease.gate.counted),
      }),
    };
  }

  /**
   * Reports what the statement labelled `label` read, from the engine's
   * record of it, once the record says it ended: asked again, less often
   * each time, for up to `RECORD_WAIT_MS`. Nothing is reported where no
   * final record appears by then, or where it cannot be read.
   */
  async #reportRecorded(
    label: string,
    recorded: NonNullable<WireEngine["recordedRead"]>,
    report: (read: RunRead) => void,
  ): Promise<void> {
    const until = Date.now() + RECORD_WAIT_MS;
    for (
      let wait = 250;
      !this.#closed && Date.now() + wait <= until;
      wait = Math.min(wait * 2, 4000)
    ) {
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
      try {
        const read = await this.session(RECORD_ASK_MS, (client) => recorded(client, label));
        if (read !== null) {
          report(read);
          return;
        }
      } catch {
        return;
      }
    }
  }

  /** Ends runs in flight and closes the pool. */
  async close(): Promise<void> {
    this.#closed = true;
    // Runs in flight end at once: their connections are cut, which fails
    // their reads, and they give the clients back destroyed.
    for (const lease of this.#leases) {
      if (lease.reading !== null) lease.client.connection.stream.destroy();
    }
    await withTimeout(this.#pool.end(), 5000).catch(ignore);
  }
}

/**
 * How `file`'s columns are written from what the server sends; null for a
 * file that is no CSV, and for one with a column that must be read first:
 * of a type `engine.csv` says nothing of, or a number that is a time.
 */
function csvColumns(
  engine: WireEngine,
  fields: readonly pg.FieldDef[],
  columns: readonly RunColumn[],
  file: FileRows,
): CsvColumn[] | null {
  if (file.keys !== undefined) return null;
  const written: CsvColumn[] = [];
  for (const [c, column] of columns.entries()) {
    const oid = (fields[c] as pg.FieldDef).dataTypeID;
    const kind = engine.csv?.(oid);
    const as = fileColumn(column, file.decoding?.[c]);
    if (kind === undefined || (kind === "number" && as.time !== null)) return null;
    written.push({ file: as, kind, parse: engine.parser(oid) });
  }
  return written;
}

/**
 * Rows the gate kept from the client, as they are handed over: the first
 * value an `OversizeValue` of the row's size, the rest missing. The rows end
 * there (`BatchStream`).
 */
function markOversize(rows: unknown[][], kept: readonly OversizeRow[]): void {
  for (const { row, bytes } of kept) {
    const fields = rows[row];
    if (fields !== undefined)
      rows[row] = fields.map((_, index) => (index === 0 ? { oversize: bytes } : null));
  }
}

/** Whether an error is the server's own (an `ErrorResponse` with a SQLSTATE), not the connection's. */
function fromServer(error: unknown): boolean {
  return (
    error instanceof Error &&
    "severity" in error &&
    typeof errorField(error, "code") === "string" &&
    /^[0-9A-Z]{5}$/.test(String(errorField(error, "code")))
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return waitAtMost(promise, ms, () => new Error("Timed out cleaning up the connection."));
}

/** `promise`, or `timedOut()`'s error once `ms` have passed. */
function waitAtMost<T>(promise: Promise<T>, ms: number, timedOut: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(timedOut()), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Sends the protocol's cancel request for a backend: a new connection to the
 * same (checked) address carrying the backend's process id and secret key.
 * The server closes that connection once it has signalled the backend, and
 * says nothing else. Settles with whether the request may still arrive: it
 * was sent, and the connection ended in another way, by an error or after
 * `CANCEL_CONNECT_MS`. Whether the statement ended is told by the run's own
 * connection, where it fails as cancelled (or at the engine's time limit).
 */
function sendCancel(
  context: ConnectContext,
  settings: ServerSettings,
  processId: number,
  secretKey: number,
): Promise<boolean> {
  const message = Buffer.alloc(16);
  message.writeInt32BE(16, 0);
  message.writeInt32BE(80_877_102, 4);
  message.writeInt32BE(processId, 8);
  message.writeInt32BE(secretKey, 12);
  const socket = connectChecked(context, settings.host, settings.port);
  let open = false;
  const timer = setTimeout(() => socket.destroy(), CANCEL_CONNECT_MS);
  timer.unref();
  socket.on("error", ignore);
  socket.on("connect", () => {
    open = true;
    // Our side stays open: a proxy between may answer its end with one of its own.
    socket.write(message);
  });
  socket.on("end", () => {
    open = false;
  });
  socket.resume();
  return new Promise((resolve) =>
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(open);
    }),
  );
}
