import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // For a test that hangs: no busy machine reaches it, and no test needs one of its own. The
    // longest, a chart drawn over every result with every setting, takes minutes on one.
    testTimeout: 900_000,
    hookTimeout: 300_000,
  },
});
