import { defineConfig } from "vitest/config";

// Real ClickHouse, MariaDB, and InfluxDB servers for their tests, when their
// binaries are here (see the scripts for where they are looked for).
export default defineConfig({
  test: {
    globalSetup: [
      "../../scripts/clickhouse-test-server.mjs",
      "../../scripts/mariadb-test-server.mjs",
      "../../scripts/influxdb-test-server.mjs",
    ],
  },
});
