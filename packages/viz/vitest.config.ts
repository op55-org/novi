import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A case that draws every kind of result takes seconds, and longer on a busy machine.
    testTimeout: 30_000,
  },
});
