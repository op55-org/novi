import type {
  BatchSource,
  Connection,
  Driver,
  DriverValue,
  RunColumn,
  RunHandle,
  RunOptions,
  RunRequest,
  StopOutcome,
} from "@novi/connectors";
import {
  BatchStream,
  COMPLETE,
  DEFAULT_STATEMENT_LIMIT,
  droppedRow,
  ResourcePool,
  RunControl,
  rowBytes,
  stoppedError,
} from "@novi/connectors";

/**
 * A slow data source that counts the statements it receives: how many,
 * how many at once at most, and which were cancelled. Every statement
 * takes `delayMs` (or waits for a gate), then answers one row: the
 * statement's number among the distinct texts it has seen, and its bound
 * values as JSON, so a test can tell whose rows a result holds.
 *
 * Its one table is `public.orders (region text, total integer)`. A
 * statement answers as many columns as it names (`AS "c0"`, `AS "c1"`, …,
 * as compiled statements do), or one for SQL written by hand.
 *
 * It keeps the driver contract's room as a real driver does: it takes its
 * first room together with a connection, or neither (`RunControl.leased`),
 * before its statement counts as received, and hands its rows over through
 * `BatchStream`, which
 * asks room for a batch before each read and gives a batch back as it
 * hands it over. A large answer reads rows ahead of its reader, counted
 * in the room and in its own account (`readAhead`), and takes each row in
 * one of rule 2's two ways (`LargeAnswer.way`).
 */

export interface CountingState {
  /** Every statement received, in order. */
  received: { text: string; params: unknown[]; runId: string }[];
  /** Statements running now. */
  running: number;
  /** The most that ran at once. */
  peak: number;
  completed: number;
  cancelled: number;
  /** How long each statement takes, in milliseconds. */
  delayMs: number;
  /**
   * Decides, for each statement received, whether it waits for a promise
   * before taking `delayMs` (or until it is cancelled); null for no wait.
   */
  hold?: ((text: string) => Promise<void> | null) | undefined;
  /**
   * How a stop ends. `confirmed` (the default): at once. `waited out`: as on
   * an engine with no time limit of its own, not confirmed, the statement
   * going on at the source (counted in `running`) until the run's own time
   * limit and its margin have passed (as `RunControl.engineLimit` reckons
   * them); the run holds its place until then.
   */
  stops?: "confirmed" | "waited out" | undefined;
  /** Stops not yet settled: statements stopped that may still run at the source. */
  lingering: number;
  /**
   * An error a statement throws once its columns are known, as a driver
   * whose connection fails while rows arrive; null or absent for none.
   */
  fails?: ((text: string) => unknown) | undefined;
  /**
   * A large answer instead of its one row, for the statements it names;
   * null or absent for the one row.
   */
  large?: ((text: string, params: readonly unknown[]) => LargeAnswer | null) | undefined;
  /** Called as each batch of a large answer is read, before it is handed over. */
  onBatch?: (() => void) | undefined;
  /** Statements whose reader stopped reading their rows before the end: stopped at the source. */
  stoppedReading: number;
  /**
   * How many connections the source has, as a driver's pool: a statement
   * holds one from before it is received until it ends at the source, and
   * waits for one while all are out. As many as are asked for where absent.
   * Read when the first statement after it is set runs.
   */
  connections?: number | undefined;
  /** Connections out now. */
  leased: number;
  /** Connections given back unused, their run's first room not there. */
  gaveBack: number;
}

/**
 * An answer of `batches` batches of one row each, whose first value is
 * text of `bytes` characters (`bytes` + 2 as a result counts it, more with
 * its other columns). Batch `n` (from 0) is read once `before(n)` settles,
 * where it gives a promise.
 */
export interface LargeAnswer {
  batches: number;
  bytes: number;
  before?: ((batch: number) => Promise<void> | null) | undefined;
  /** The bytes of row `n`'s text, where they differ from `bytes`. */
  sizes?: ((row: number) => number) | undefined;
  /**
   * How a row its room has no space for is taken in: `ask` leaves it at
   * the engine and waits for its room (PostgreSQL's family, streams over
   * HTTP); `take` has it in hand, and takes its room at once or drops it,
   * keeping its size (the default; SQLite's worker).
   */
  way?: "ask" | "take" | undefined;
  /** Rows read ahead of the reader, each counted in the room as it is read; none by default. */
  readAhead?: number | undefined;
}

export function countingState(delayMs = 200): CountingState {
  return {
    received: [],
    running: 0,
    peak: 0,
    completed: 0,
    cancelled: 0,
    delayMs,
    lingering: 0,
    stoppedReading: 0,
    leased: 0,
    gaveBack: 0,
  };
}

/** The margin an engine's own limit has past the run's, as `RunControl.engineLimit` adds it. */
const engineMargin = (timeoutMs: number) => Math.max(2_000, Math.ceil(timeoutMs * 0.05));

/** How many distinct texts each statement was among, for its answer. */
function numberOf(state: CountingState, text: string): number {
  const texts = [...new Set(state.received.map((statement) => statement.text))];
  return texts.indexOf(text) + 1;
}

function columnsOf(text: string): RunColumn[] {
  const named = new Set([...text.matchAll(/AS "c(\d+)"/g)].map((match) => Number(match[1])));
  const count = Math.max(1, named.size);
  return Array.from({ length: count }, (_, index) => ({
    name: `c${index}`,
    databaseType: index === 0 ? "text" : "integer",
    baseType: index === 0 ? "string" : "integer",
  }));
}

export function createCountingDriver(state: CountingState, id = "counting"): Driver {
  return {
    id,
    displayName: "Counting engine",
    experimental: false,
    form: { sections: [{ controls: [{ kind: "text", key: "host", label: "Host" }] }] },
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: false,
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: false,
    },
    async connect(): Promise<Connection> {
      /** The source's connections, once it has a number of them. */
      let pool: ResourcePool<symbol> | null = null;
      return {
        async test() {
          return { version: "Counting 1.0" };
        },
        async *introspect() {
          yield [
            {
              schema: "public",
              name: "orders",
              kind: "table" as const,
              description: null,
              rowEstimate: null,
              columns: [
                {
                  name: "region",
                  databaseType: "text",
                  baseType: "string" as const,
                  temporalStorage: null,
                  nullable: true,
                  primaryKey: false,
                  declaredPrimaryKey: false,
                  position: 0,
                  description: null,
                },
                {
                  name: "total",
                  databaseType: "integer",
                  baseType: "integer" as const,
                  temporalStorage: null,
                  nullable: true,
                  primaryKey: false,
                  declaredPrimaryKey: false,
                  position: 1,
                  description: null,
                },
              ],
              foreignKeys: [],
              partitionKey: [],
              sortKey: [],
              mainTime: null,
            },
          ];
        },
        async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
          if (request.kind !== "sql") throw new Error("The counting engine runs SQL only.");
          const text = String(request.text);
          const params = [...(request.params as unknown[])];
          const control = new RunControl(options);
          const room = control.room;
          if (pool === null && state.connections !== undefined) {
            pool = new ResourcePool<symbol>(state.connections, {
              create: async () => Symbol("connection"),
              destroy: () => undefined,
            });
          }
          const connections = pool;
          let lease: symbol | null;
          try {
            // A connection with its first room, or neither: the statement is not sent before.
            lease = await control.leased(
              async () => {
                const taken = connections === null ? null : await connections.acquire(control);
                state.leased++;
                return taken;
              },
              (unused) => {
                state.leased--;
                state.gaveBack++;
                if (unused !== null) connections?.release(unused, true);
              },
            );
          } catch (error) {
            control.dispose();
            throw error;
          }
          state.received.push({ text, params, runId: options.runId });
          state.running++;
          state.peak = Math.max(state.peak, state.running);
          const limitEnds = Date.now() + options.timeoutMs + engineMargin(options.timeoutMs);
          // A stop waited out: the statement ends at the source only when its limit has passed.
          let runsOn = false;
          let ended = false;
          const end = () => {
            if (ended) return;
            ended = true;
            state.running--;
            state.leased--;
            if (lease !== null) connections?.release(lease, true);
          };
          try {
            await new Promise<void>((resolve, reject) => {
              let timer: NodeJS.Timeout | undefined;
              const stop = () => {
                clearTimeout(timer);
                state.cancelled++;
                if (state.stops === "waited out") {
                  runsOn = true;
                  state.lingering++;
                  const settled = new Promise<StopOutcome>((resolve) => {
                    setTimeout(
                      () => {
                        state.lingering--;
                        end();
                        resolve({
                          confirmed: false,
                          reason: "The counting engine cannot say whether a statement stopped.",
                        });
                      },
                      Math.max(0, limitEnds - Date.now()),
                    ).unref();
                  });
                  options.lingering?.(settled);
                } else {
                  options.lingering?.(Promise.resolve({ confirmed: true }));
                }
                reject(stoppedError("cancelled"));
              };
              const proceed = () => {
                if (options.signal.aborted) return;
                timer = setTimeout(() => {
                  options.signal.removeEventListener("abort", stop);
                  resolve();
                }, state.delayMs);
              };
              if (options.signal.aborted) {
                stop();
                return;
              }
              options.signal.addEventListener("abort", stop, { once: true });
              const held = state.hold?.(text) ?? null;
              if (held === null) proceed();
              else void held.then(proceed);
            });
          } catch (error) {
            if (!runsOn) end();
            control.dispose();
            throw error;
          }
          const columns = columnsOf(text);
          const row: DriverValue[] = [
            `${numberOf(state, text)}:${JSON.stringify(params)}`,
            ...columns.slice(1).map(() => 1),
          ];
          const failure = state.fails?.(text) ?? null;
          const large = state.large?.(text, params) ?? null;
          /** Rows read ahead of the reader, each with what the room counts for it. */
          const pending: { row: DriverValue[]; bytes: number }[] = [];
          let read = 0;
          let done = false;
          /** Reads the next row from the engine into `pending`, in the room as `large.way` says. */
          const readRow = async (answer: LargeAnswer): Promise<void> => {
            const at = read++;
            const before = answer.before?.(at) ?? null;
            if (before !== null) await before;
            state.onBatch?.();
            const value = "x".repeat(answer.sizes?.(at) ?? answer.bytes);
            const next: DriverValue[] = [value, ...columns.slice(1).map(() => at)];
            const bytes = rowBytes(next);
            if (answer.way === "ask" && room.held - room.taken < bytes) {
              // Left at the engine until its room is there.
              await room.ask(bytes);
            }
            if (room.take(bytes)) {
              pending.push({ row: next, bytes });
              return;
            }
            // Dropped where it was measured: its size kept, and the rows end with it.
            droppedRow(next, bytes);
            pending.push({ row: next, bytes: 0 });
            done = true;
          };
          const source: BatchSource = {
            read: async () => {
              if (failure !== null) throw failure;
              if (large === null) {
                if (read++ > 0) return COMPLETE;
                return [row];
              }
              // What it reads ahead, then a batch of the first row read.
              while (!done && read < large.batches && pending.length <= (large.readAhead ?? 0)) {
                await readRow(large);
              }
              const first = pending.shift();
              if (first === undefined) return COMPLETE;
              return [first.row];
            },
            release: async (complete) => {
              if (complete) state.completed++;
              else if (failure === null) state.stoppedReading++;
              // What was read ahead and not handed over is let go.
              for (const left of pending.splice(0)) room.take(-left.bytes);
              end();
              control.dispose();
            },
            translate: (error) => error,
          };
          return {
            columns,
            batches: new BatchStream(source, control, null),
            engineId: options.runId,
            readAhead: () => ({
              rows: pending.length,
              bytes: pending.reduce((sum, left) => sum + left.bytes, 0),
            }),
          };
        },
        async close() {},
      };
    },
  };
}
