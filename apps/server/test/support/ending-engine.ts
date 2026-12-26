import type { DriverValue, RunEnd, serveDriver as ServeDriver } from "@novi/connectors";
import { NoviError } from "@novi/core/engine";

// The package's whole index loads every driver with its library, which would be most of the time
// a test of a host's end takes. Novi's own hosts load this file alone too.
const serve = new URL("./host/serve.ts", import.meta.resolve("@novi/connectors"));
const { serveDriver } = (await import(serve.href)) as { serveDriver: typeof ServeDriver };

/** A real child process. Markers can fail a binding, end a host or stall a pull. */
export default serveDriver(() => ({
  async connect() {
    return {
      async test() {
        return { version: "1" };
      },
      async *introspect() {
        yield [];
      },
      async run(request) {
        if (String(request.text).includes("binding_marker")) {
          throw new NoviError("invalid-query", "Check the column name.");
        }
        async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
          if (String(request.text).includes("restart_marker")) process.exit(1);
          if (String(request.text).includes("unresponsive_marker")) {
            await new Promise<void>(() => {});
          }
          yield [[process.pid]];
          return { complete: true };
        }
        return {
          columns: [{ name: "pid", databaseType: "integer", baseType: "integer" }],
          batches: batches(),
          engineId: String(process.pid),
          readAhead: () => ({ rows: 0, bytes: 0 }),
        };
      },
      async close() {},
    };
  },
}));
