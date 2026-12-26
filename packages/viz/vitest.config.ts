import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // For a test that hangs: no busy machine reaches it, and no test needs one of its own. The
    // longest is a chart drawn with every setting over every result (`NOVI_TEST_DRAWINGS=all`).
    testTimeout: 900_000,
    hookTimeout: 300_000,
  },
});
