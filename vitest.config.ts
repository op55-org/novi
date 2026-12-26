import { defineConfig } from "vitest/config";

/**
 * Every package's tests in one run (`pnpm test`): one set of workers for all
 * of them, so no suite waits for another's longest file. A package's own
 * run (`pnpm --filter @novi/sql test`) uses its own configuration alone.
 */
export default defineConfig({
  test: {
    projects: ["packages/*", "apps/*"],
    reporters: [
      "default",
      "./scripts/engine-cases-reporter.mjs",
      // On GitHub, names each failure on the run's page and beside its line.
      ...(process.env.GITHUB_ACTIONS ? ["github-actions"] : []),
    ],
  },
});
