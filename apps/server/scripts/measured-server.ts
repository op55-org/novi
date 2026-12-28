/**
 * Novi as `src/main.ts` starts it, counting what it does, for
 * `scripts/measure.mjs`, which starts it with a channel (`ipc`) and
 * `--expose-gc`. It changes nothing of the server: it counts the
 * statements Drizzle sends to the application database, wraps each
 * engine's driver to count what is asked of data sources and the rows they
 * return, and samples the heap. What a driver sends of its own accord (a
 * session's settings, the many statements of one reading of a catalog) is
 * not seen here.
 *
 * Messages it takes, each answered with one:
 *
 * | Sent | Answered |
 * | --- | --- |
 * | `{ type: "reset" }` | `{ type: "reset" }`, once garbage is collected and every count is zero |
 * | `{ type: "read" }` | `{ type: "read", tally }`, the counts since the last reset (`Tally`) |
 *
 * What a request does is counted under its route, ids left out; the rest
 * (jobs, heartbeats) under `BACKGROUND`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type IncomingMessage, Server } from "node:http";
import type { Connection, DriverValue, RunEnd, RunHandle } from "@novi/connectors";
import { NodePgPreparedQuery } from "drizzle-orm/node-postgres/session";
import { PglitePreparedQuery } from "drizzle-orm/pglite/session";
import { builtinEngines, type EngineDefinition } from "../src/engines.ts";
import { startNovi } from "../src/start.ts";

/** Where work outside any request is counted. */
const BACKGROUND = "background";
/** How often the heap is sampled, in milliseconds: a peak shorter than this can be missed. */
const HEAP_SAMPLE_MS = 10;

interface Work {
  requests: number;
  /** Statements Drizzle sent to the application database, without the ones that begin and end a transaction. */
  statements: number;
  /** The same by text, with how long each was waited for in all. */
  texts: Record<string, { count: number; ms: number; rows: number }>;
  /** Statements given to data sources' drivers to run, and readings of a whole catalog, each as one. */
  sourceRuns: number;
  /** Rows data sources returned; of a catalog, its tables. */
  sourceRows: number;
}

export interface Tally {
  byRoute: Record<string, Work>;
  heap: {
    /** After the collection at the last reset, in bytes. */
    before: number;
    /** The most of the samples since, with what was not collected yet. */
    peak: number;
  };
  /** Processor time this process used since the last reset, all threads together. */
  cpuMs: number;
}

const routes = new AsyncLocalStorage<string>();
let byRoute: Record<string, Work> = {};
let heapBefore = 0;
let heapPeak = 0;
let cpuBefore = process.cpuUsage();

function work(): Work {
  const route = routes.getStore() ?? BACKGROUND;
  byRoute[route] ??= {
    requests: 0,
    statements: 0,
    texts: {},
    sourceRuns: 0,
    sourceRows: 0,
  };
  return byRoute[route];
}

function sampleHeap() {
  heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
}

function reset() {
  (globalThis as { gc?: () => void }).gc?.();
  byRoute = {};
  heapBefore = process.memoryUsage().heapUsed;
  heapPeak = heapBefore;
  cpuBefore = process.cpuUsage();
}

// -- Requests -----------------------------------------------------------------

const ID = /[0-9a-f]{8}-[0-9a-f-]{27}/gi;

/** A request's route: its method and path, each id as `:id`, a file of the web app as one. */
function routeOf(request: IncomingMessage): string {
  const path = (request.url ?? "/").split("?")[0] ?? "/";
  const named = path.startsWith("/api/")
    ? path.replace(ID, ":id")
    : path.startsWith("/assets/")
      ? "/assets/*"
      : "a page or a file beside it";
  return `${request.method} ${named}`;
}

const emit = Server.prototype.emit;
Server.prototype.emit = function (this: Server, event: string, ...args: unknown[]) {
  const pass = () => Reflect.apply(emit, this, [event, ...args]);
  if (event !== "request") return pass();
  return routes.run(routeOf(args[0] as IncomingMessage), () => {
    work().requests++;
    return pass();
  });
} as typeof emit;

// -- The application database ---------------------------------------------------

const TRANSACTION = /^\s*(begin|commit|rollback|savepoint|release|set transaction)\b/i;

type Prepared = {
  execute: (...args: unknown[]) => Promise<unknown>;
  getQuery: () => { sql: string };
};

function countStatements(prototype: object) {
  const prepared = prototype as Prepared;
  const execute = prepared.execute;
  prepared.execute = async function (this: Prepared, ...args) {
    const { sql } = this.getQuery();
    if (TRANSACTION.test(sql)) return execute.apply(this, args);
    const counted = work();
    counted.statements++;
    counted.texts[sql] ??= { count: 0, ms: 0, rows: 0 };
    const text = counted.texts[sql];
    text.count++;
    const started = performance.now();
    const result = await execute.apply(this, args);
    text.ms += performance.now() - started;
    const rows =
      typeof result === "object" && result !== null && "rows" in result ? result.rows : result;
    if (Array.isArray(rows)) text.rows += rows.length;
    sampleHeap();
    return result;
  };
}
countStatements(PglitePreparedQuery.prototype);
countStatements(NodePgPreparedQuery.prototype);

// -- Data sources -----------------------------------------------------------------

async function* countedRows(
  batches: RunHandle["batches"],
  counted: Work,
): AsyncGenerator<DriverValue[][], RunEnd> {
  const rows = batches[Symbol.asyncIterator]();
  let ended = false;
  try {
    for (;;) {
      const next = await rows.next();
      if (next.done) {
        ended = true;
        return next.value;
      }
      counted.sourceRows += next.value.length;
      yield next.value;
    }
  } finally {
    if (!ended) await rows.return?.();
  }
}

/** `target` with some members replaced, every other its own. */
function over<T extends object>(target: T, replaced: Partial<T>): T {
  return new Proxy(target, {
    get(_, property) {
      if (Object.hasOwn(replaced, property)) return replaced[property as keyof T];
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A data source's connection, its runs and readings of its catalog counted. */
function countedConnection(connection: Connection): Connection {
  return over(connection, {
    async run(request, options) {
      const counted = work();
      counted.sourceRuns++;
      const handle = await connection.run(request, options);
      return over(handle, { batches: countedRows(handle.batches, counted) });
    },
    async *introspect(options) {
      const counted = work();
      counted.sourceRuns++;
      for await (const tables of connection.introspect(options)) {
        counted.sourceRows += tables.length;
        yield tables;
      }
    },
  });
}

/**
 * Counts what is asked of an engine's data sources, in the driver itself: a
 * copy of an engine would be another part with a name of Novi's own, which
 * a start refuses (`offered`).
 */
function countEngine({ driver }: EngineDefinition) {
  const connect = driver.connect.bind(driver);
  driver.connect = async (config, context) => countedConnection(await connect(config, context));
}

// ---------------------------------------------------------------------------------

process.on("message", (message: { type: string }) => {
  if (message.type === "reset") {
    reset();
    process.send?.({ type: "reset" });
  } else if (message.type === "read") {
    sampleHeap();
    const { user, system } = process.cpuUsage(cpuBefore);
    const tally: Tally = {
      byRoute,
      heap: { before: heapBefore, peak: heapPeak },
      cpuMs: (user + system) / 1000,
    };
    process.send?.({ type: "read", tally });
  }
});
// The channel alone does not keep a stopping server up.
process.channel?.unref();
setInterval(sampleHeap, HEAP_SAMPLE_MS).unref();
reset();

const engines = builtinEngines();
for (const engine of engines) countEngine(engine);
await startNovi({ engines });
