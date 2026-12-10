import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each test file starts its own in-memory PGlite and migrates it.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // A real InfluxDB 3 Core for the agents' run of a question in InfluxQL,
    // when its binary is here (the script says where it is looked for).
    globalSetup: ["../../scripts/influxdb-test-server.mjs"],
  },
});
