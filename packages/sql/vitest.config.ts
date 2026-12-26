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
    // Each file opens every engine here before its tests, the servers among them, and makes
    // its tables in each: on a busy machine that outlasts the default of ten seconds.
    hookTimeout: 60_000,
    // A case runs on each of them, servers and stand-ins alike.
    testTimeout: 30_000,
    // The usual report, and how many cases ran on each engine.
    reporters: ["default", "../../scripts/engine-cases-reporter.mjs"],
  },
});
