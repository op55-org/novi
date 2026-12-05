import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each test file starts its own in-memory PGlite and migrates it.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
