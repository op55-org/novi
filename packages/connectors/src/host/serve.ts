import { NoviError } from "@novi/core/engine";
import type {
  ConnectContext,
  Connection,
  Driver,
  IntrospectedTable,
  StopOutcome,
} from "../types.ts";
import type { Channel } from "./channel.ts";
import type { ServerCalls, Source, Statements } from "./protocol.ts";

interface Operation {
  controller: AbortController;
  stops: Promise<StopOutcome>[];
  reading?: Promise<unknown>;
  iterator?: AsyncIterator<unknown>;
}

/**
 * Streams in the host. A stop races both opening and reading. Wait for the
 * driver to finish both before confirming, including any stop it handed on.
 */
export function serveStatements(
  run: Connection["run"],
  report?: ServerCalls["report"],
  operations = new Map<number, Operation>(),
): Statements {
  return {
    async run(id, request, options) {
      const op: Operation = { controller: new AbortController(), stops: [] };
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
    async next(id) {
      const op = operations.get(id);
      if (!op?.iterator) throw new NoviError("internal", "The query has no open rows.");
      try {
        const reading = op.iterator.next();
        op.reading = reading;
        const result = await reading;
        if (result.done) operations.delete(id);
        return result as Awaited<ReturnType<Statements["next"]>>;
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
          op = { controller, iterator, stops: [] };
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
