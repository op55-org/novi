import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { duckdbDriver } from "../src/index.ts";
import { context, path } from "./engines/duckdb.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { until } from "./support/waiting.ts";

const MB = 1024 * 1024;

/** What a process holds of its own, in bytes. */
const own = (pid: number) =>
  Number(/^RssAnon:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]) * 1024;

// DuckDB's builds for Linux with glibc have an allocator of their own, which keeps what is freed
// until told; the library takes the build for the C library Node itself runs on.
const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
it.runIf(header.glibcVersionRuntime)("gives large answers' memory back to Linux", async () => {
  let pid = 0;
  const started = (message: unknown) => {
    pid = (message as { pid: number }).pid;
  };
  subscribe("novi.engine.host", started);
  const connection = await duckdbDriver().connect({ path }, context);
  try {
    const read = async (rows: number) => {
      const handle = await connection.run(
        { kind: "sql", text: `SELECT repeat('x', ${MB}) FROM range(${rows})`, params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 60_000 },
      );
      let read = 0;
      for await (const batch of handle.batches) read += batch.length;
      expect(read).toBe(rows);
    };
    await read(8);
    const before = own(pid);
    for (let n = 0; n < 3; n++) await read(32);
    await until(() => own(pid) - before < 32 * MB, "less held than one of the answers", 500);
  } finally {
    await connection.close();
    unsubscribe("novi.engine.host", started);
  }
});
