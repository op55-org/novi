import { defineConfig } from "vitest/config";

// Real ClickHouse, MariaDB, InfluxDB, and PostgreSQL servers for their tests, when their
// programs are here (see the scripts for where they are looked for).
export default defineConfig({
  test: {
    globalSetup: [
      "../../scripts/clickhouse-test-server.mjs",
      "../../scripts/mariadb-test-server.mjs",
      "../../scripts/influxdb-test-server.mjs",
      "../../scripts/postgres-test-server.mjs",
    ],
    // The servers answer every suite of a run at once: on a busy machine a case waits its turn.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // The usual report, and how many cases ran on each engine, and what each could not observe.
    reporters: ["default", "../../scripts/engine-cases-reporter.mjs"],
  },
});
