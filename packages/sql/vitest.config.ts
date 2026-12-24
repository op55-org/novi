import { defineConfig } from "vitest/config";

// Real ClickHouse, MariaDB, InfluxDB, and PostgreSQL servers for their tests, when their
// programs are here (see the scripts for where they are looked for).
export default defineConfig({
  test: {
    globalSetup: [
      "../../scripts/clickhouse-test-server.mjs",
      "../../scripts/mariadb-test-server.mjs",
      "../../scripts/influxdb-test-server.mjs",
      "../../scripts/influxdb-files-test-server.mjs",
      "../../scripts/postgres-test-server.mjs",
    ],
    // For a test that hangs: no busy machine reaches it, and no test needs one of its own.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // The usual report, and how many cases ran on each engine.
    reporters: ["default", "../../scripts/engine-cases-reporter.mjs"],
  },
});
