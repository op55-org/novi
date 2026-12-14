import { getHeapStatistics } from "node:v8";
import { NoviError } from "@novi/core";
import { serveDriver } from "../../src/host/serve.ts";
import type { DriverValue, RunEnd } from "../../src/types.ts";

/** A driver whose behaviour is visible only through its connection and its process. */
export default serveDriver(() => ({
  async connect(config, context) {
    if (config.die) process.exit(1);
    await context.resolveFile("file");
    return {
      async test() {
        return { version: String(process.pid) };
      },
      async *introspect() {
        yield [];
      },
      async run(request, options) {
        if (request.kind === "hang") return new Promise(() => undefined);
        if (request.kind === "block") {
          options.reportRead?.({ rows: 0, bytes: null, billedBytes: null, final: false });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        if (request.kind === "texts") {
          // One batch of rows of one text each, of the lengths asked for; the server is told the run reached here.
          await context.resolveFile("texts");
          const lengths = request.lengths as number[];
          return {
            columns: [{ name: "text", databaseType: "", baseType: "string" }],
            batches: (async function* (): AsyncGenerator<DriverValue[][], RunEnd> {
              yield lengths.map((length) => ["x".repeat(length)]);
              return { complete: true };
            })(),
            engineId: String(process.pid),
            readAhead: () => ({ rows: 0, bytes: 0 }),
          };
        }
        async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
          for (let rows = 1; rows <= 2; rows++) {
            await context.resolveFile(String(rows));
            options.reportRead?.({ rows, bytes: null, billedBytes: null, final: rows === 2 });
            yield [[9007199254740993n, " 1.00 ", { byteLength: 15 }, null, rows]];
          }
          if (request.kind === "fail") {
            throw new NoviError("invalid-query", "Check the field.", { details: { position: 4 } });
          }
          return { complete: false, cut: "rows" };
        }
        return {
          columns: [
            {
              name: process.env.NOVI_HOST_CANARY ?? "",
              databaseType: String(getHeapStatistics().heap_size_limit),
              baseType: "string",
            },
          ],
          batches: batches(),
          engineId: String(process.pid),
          readAhead: () => ({ rows: 0, bytes: 0 }),
        };
      },
      async close() {},
    };
  },
}));
