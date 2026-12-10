import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each test file starts its own in-memory PGlite and migrates it. The tests of several
    // servers also run on a PostgreSQL server started for the run, when its programs are here
    // (see the script for where they are looked for).
    globalSetup: ["../../scripts/postgres-test-server.mjs"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
