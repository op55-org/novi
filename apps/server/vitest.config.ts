import { configDefaults, defineConfig } from "vitest/config";
import { testServers } from "../../scripts/engine-test-servers.mjs";

/** The tests that put several engines side by side: their servers start only when one of them runs. */
const ENGINES = [
  "test/combined-engines.test.ts",
  "test/windows-engines.test.ts",
  "test/sql-columns-engines.test.ts",
];

export default defineConfig({
  test: {
    // Each test file starts its own in-memory PGlite and migrates it. Real servers started for
    // the run, when their programs are here: each script says where it looks for them and
    // what the server's tests need it for.
    globalSetup: await testServers("apps/server"),
    testTimeout: 30_000,
    hookTimeout: 60_000,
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
          globalSetup: await testServers("apps/server:engines"),
        },
      },
    ],
  },
});
