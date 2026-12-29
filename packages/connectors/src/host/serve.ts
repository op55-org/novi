import { NoviError } from "@novi/core/engine";
import { batchBytes, rowBytes } from "../batch-bytes.ts";
import { BatchStream } from "../run-control.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  DriverValue,
  IntrospectedTable,
  RunEnd,
  StopOutcome,
} from "../types.ts";
import type { Channel } from "./channel.ts";
import type { NextRows, ServerCalls, Source, Statements } from "./protocol.ts";

interface Operation {
  controller: AbortController;
  stops: Promise<StopOutcome>[];
  reading?: Promise<unknown>;
  iterator?: AsyncIterator<unknown>;
  /** Rows of the driver's last batch that the server's run had no room for yet. */
  kept?: DriverValue[][] | undefined;
  /** The bytes `kept` counts for (`batchBytes`). */
  bytes: number;
}

/**
 * The first rows of `rows` that fit `room` bytes (`rowBytes`), the whole
 * batch itself where it fits and otherwise taken from it. With `granted`,
 * the first whatever the room. Where none fits, what the first needs,
 * and `rows` keeps them all.
 */
function fitting(rows: DriverValue[][], room: number, granted: boolean): NextRows {
  let bytes = 0;
  let count = 0;
  while (count < rows.length) {
    const size = rowBytes(rows[count] as DriverValue[]);
    if (bytes + size > room && !(granted && count === 0)) break;
    bytes += size;
    count++;
  }
  if (count === 0) return { wants: rowBytes(rows[0] as DriverValue[]) };
  return { rows: count === rows.length ? rows : rows.splice(0, count), bytes };
}

/**
 * Streams in the host. A stop races both opening and reading. Wait for the
 * driver to finish both before confirming, including any stop it handed on.
 * A batch's rows leave for the server as its run has room for them; the
 * driver is asked for its next batch once none are kept.
 */
export function serveStatements(
  run: Connection["run"],
  report?: ServerCalls["report"],
  operations = new Map<number, Operation>(),
): Statements {
  return {
    async run(id, request, options) {
      const op: Operation = { controller: new AbortController(), stops: [], bytes: 0 };
      operations.set(id, op);
      try {
        const opening = run(request, {
          ...options,
          signal: op.controller.signal,
          // The server owns the clock. Its stop reaches this controller.
          timeoutMs: Number.POSITIVE_INFINITY,
          lingering: (stop) => op.stops.push(stop),
          reportRead: (read) => report?.(id, read),
        });
        op.reading = opening;
        const handle = await opening;
        op.iterator = handle.batches[Symbol.asyncIterator]();
        return { columns: handle.columns, engineId: handle.engineId };
      } catch (error) {
        operations.delete(id);
        throw error;
      }
    },
    async next(id, room, granted) {
      const op = operations.get(id);
      if (!op?.iterator) throw new NoviError("internal", "The query has no open rows.");
      try {
        while (!op.kept?.length) {
          const reading = (op.iterator as AsyncIterator<DriverValue[][], RunEnd>).next();
          op.reading = reading;
          const result = await reading;
          if (result.done) {
            operations.delete(id);
            return { end: result.value };
          }
          op.kept = result.value;
          op.bytes =
            op.iterator instanceof BatchStream ? op.iterator.lastBytes : batchBytes(result.value);
        }
        const { kept } = op;
        const next =
          op.bytes <= room ? { rows: kept, bytes: op.bytes } : fitting(kept, room, granted);
        if ("rows" in next) {
          if (next.rows === kept) op.kept = undefined;
          op.bytes -= next.bytes;
        }
        return next;
      } catch (error) {
        operations.delete(id);
        throw error;
      } finally {
        op.reading = undefined;
      }
    },
    async stop(id, abort) {
      const op = operations.get(id);
      if (!op) return;
      if (abort) op.controller.abort();
      await op.reading?.catch(() => undefined);
      await op.iterator?.return?.();
      operations.delete(id);
      if ((await Promise.all(op.stops)).some((stop) => !stop.confirmed)) {
        throw new NoviError("query-failed", "The engine did not confirm the stop.");
      }
    },
  };
}

/** The child entry point of a hosted driver. The factory is loaded only inside the child. */
export function serveDriver(factory: (settings: unknown) => Pick<Driver, "connect">) {
  return (server: Channel<ServerCalls>): Source => {
    let connection: Connection;
    const operations = new Map<number, Operation>();
    return {
      ...serveStatements(
        (request, options) => connection.run(request, options),
        (id, read) => void server.call("report", id, read),
        operations,
      ),
      async connect(config, session, settings) {
        const context: ConnectContext = {
          sourceTimeZone: session.sourceTimeZone,
          session: session.session,
          syntax(language) {
            const syntax = session.languages[language];
            if (!syntax)
              throw new NoviError("unsupported", "The engine needs its language’s syntax.");
            return syntax;
          },
          resolveFile: (path) => server.call("resolveFile", path),
          resolveHost: (...args) => server.call("resolveHost", ...args),
          workDirectory: session.workDirectory ? () => server.call("workDirectory") : undefined,
        };
        connection = await factory(settings).connect(config, context);
      },
      test: () => connection.test(),
      async list(id, options) {
        let op = operations.get(id);
        if (!op) {
          const controller = new AbortController();
          const iterator = connection
            .introspect({ ...options, signal: controller.signal })
            [Symbol.asyncIterator]();
          op = { controller, iterator, stops: [], bytes: 0 };
          operations.set(id, op);
        }
        const iterator = op.iterator as AsyncIterator<IntrospectedTable[]>;
        if (!iterator) throw new NoviError("internal", "The listing is closed.");
        const page = iterator.next();
        op.reading = page;
        try {
          return await page;
        } finally {
          op.reading = undefined;
        }
      },
      async close() {
        await connection.close();
      },
    };
  };
}
