import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // For a test that hangs: no busy machine reaches it, and no test needs one of its own.
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
