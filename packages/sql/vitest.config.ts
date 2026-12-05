import { defineConfig } from "vitest/config";

// A real ClickHouse server for the ClickHouse tests, when its binary is here
// (see the script for where it is looked for).
export default defineConfig({
  test: { globalSetup: ["../../scripts/clickhouse-test-server.mjs"] },
});
