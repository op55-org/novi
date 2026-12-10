import type {
  Connection,
  Driver,
  DriverValue,
  RunColumn,
  RunEnd,
  RunHandle,
  RunOptions,
  RunRequest,
} from "@novi/connectors";
import { stoppedError } from "@novi/connectors";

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
}

export function countingState(delayMs = 200): CountingState {
  return { received: [], running: 0, peak: 0, completed: 0, cancelled: 0, delayMs };
}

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
                options.lingering?.(Promise.resolve({ confirmed: true }));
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
            end();
            throw error;
          }
          const columns = columnsOf(text);
          const row: DriverValue[] = [
            `${numberOf(state, text)}:${JSON.stringify(params)}`,
            ...columns.slice(1).map(() => 1),
          ];
          async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
            try {
              yield [row];
              state.completed++;
              return { complete: true };
            } finally {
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
