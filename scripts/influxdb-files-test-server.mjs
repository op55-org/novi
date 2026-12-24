// A second InfluxDB 3 Core for the tests of `packages/sql`, provided to
// them as `influxdbFiles`: it reads at most two of a table's files in one
// query (`--query-file-limit`, 432 on Core by default, about three days of
// a table) and writes what it holds to files at once, so a test can see
// which of a table's files a question reads. It is started, handed over,
// and stopped as influxdb-test-server.mjs does its own; without the binary,
// tests are given the reason instead and skip.

import { provideServer } from "./influxdb-test-server.mjs";

let running;

/** The compiler's tests of the files a question reads. */
export const startedFor = ["packages/sql"];

/** Vitest's global setup: provides `influxdbFiles` to the tests. */
export async function setup(project) {
  running = await provideServer(project, "influxdbFiles", [
    "--query-file-limit",
    "2",
    "--wal-files-per-snapshot",
    "1",
    "--force-snapshot-max-age",
    "1s",
  ]);
}

export async function teardown() {
  await running?.stop();
  running = undefined;
}
