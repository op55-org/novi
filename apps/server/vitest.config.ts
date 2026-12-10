import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each test file starts its own in-memory PGlite and migrates it. Real servers started for
    // the run, when their programs are here (each script says where it looks for them): a
    // PostgreSQL server, for the tests of several servers and of real sessions, and an
    // InfluxDB 3 Core, for the agents' run of a question in InfluxQL.
    globalSetup: [
      "../../scripts/postgres-test-server.mjs",
      "../../scripts/influxdb-test-server.mjs",
    ],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
