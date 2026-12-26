import { configDefaults, defineConfig } from "vitest/config";

/** The tests that put several engines side by side: their servers start only when one of them runs. */
const ENGINES = [
  "test/combined-engines.test.ts",
  "test/pivot-engines.test.ts",
  "test/windows-engines.test.ts",
  "test/sql-columns-changes.test.ts",
  "test/sql-columns-engines.test.ts",
  "test/sql-columns-files.test.ts",
  "test/sql-columns-others.test.ts",
];

export default defineConfig({
  test: {
    // Real servers started for the run, when their programs are here: each script says where
    // it looks for them and what the server's tests need it for. Then the migrated databases
    // each test file's own are copied from.
    globalSetup: ["../../scripts/engine-test-servers.mjs", "./test/support/template.ts"],
    // For a test that hangs: no busy machine reaches it, and no test needs one of its own.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    projects: [
      {
        extends: true,
        test: { name: "server", exclude: [...configDefaults.exclude, ...ENGINES] },
      },
      {
        extends: true,
        // More engines' servers, for questions over several data sources on them and tables read
        // on in windows over each engine's values.
        test: {
          name: "engines",
          include: ENGINES,
          globalSetup: ["../../scripts/engine-test-servers.mjs"],
        },
      },
    ],
  },
});
