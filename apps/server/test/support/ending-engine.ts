import { type DriverValue, type RunEnd, serveDriver } from "@novi/connectors";

/** A real child process. The first pull either ends it or identifies where the statement ran. */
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
        async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
          if (String(request.text).includes("restart_marker")) process.exit(1);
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
