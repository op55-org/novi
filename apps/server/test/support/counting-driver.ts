import type {
  Connection,
  Driver,
  DriverValue,
  RunColumn,
  RunEnd,
  RunHandle,
  RunOptions,
  RunRequest,
  StopOutcome,
} from "@novi/connectors";
import { DEFAULT_STATEMENT_LIMIT, stoppedError } from "@novi/connectors";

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
}

/**
 * An answer of `batches` batches of one row each, whose first value is
 * text of `bytes` characters (`bytes` + 2 as a result counts it). Batch
 * `n` (from 0) is read once `before(n)` settles, where it gives a promise.
 */
export interface LargeAnswer {
  batches: number;
  bytes: number;
  before?: ((batch: number) => Promise<void> | null) | undefined;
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
            },
          ];
        },
        async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
          if (request.kind !== "sql") throw new Error("The counting engine runs SQL only.");
          const text = String(request.text);
          const params = [...(request.params as unknown[])];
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
            throw error;
          }
          const columns = columnsOf(text);
          const row: DriverValue[] = [
            `${numberOf(state, text)}:${JSON.stringify(params)}`,
            ...columns.slice(1).map(() => 1),
          ];
          const failure = state.fails?.(text) ?? null;
          const large = state.large?.(text, params) ?? null;
          async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
            let reachedEnd = false;
            let failed = false;
            try {
              if (failure !== null) throw failure;
              if (large === null) {
                yield [row];
              } else {
                const value = "x".repeat(large.bytes);
                for (let batch = 0; batch < large.batches; batch++) {
                  const before = large.before?.(batch) ?? null;
                  if (before !== null) await before;
                  state.onBatch?.();
                  yield [[value, ...columns.slice(1).map(() => batch)]];
                }
              }
              reachedEnd = true;
              state.completed++;
              return { complete: true };
            } catch (error) {
              failed = true;
              throw error;
            } finally {
              if (!reachedEnd && !failed) state.stoppedReading++;
              end();
            }
          }
          return { columns, batches: batches(), engineId: options.runId };
        },
        async close() {},
      };
    },
  };
}
