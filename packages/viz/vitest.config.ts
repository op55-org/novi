import { defineConfig } from "vitest/config";

// The suite reads the table each Herceg mark was handed: test/setup.ts
// wraps Herceg's mark functions for every test file (test/handed.ts).
export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
