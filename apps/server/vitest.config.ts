import { configDefaults, defineConfig } from "vitest/config";

/** The tests that also read ClickHouse and MariaDB servers: those start only when one of them runs. */
const ENGINES = [
  "test/combined-engines.test.ts",
  "test/pivot-engines.test.ts",
  "test/windows-engines.test.ts",
  "test/sql-columns-engines.test.ts",
];

export default defineConfig({
  test: {
    // Real servers started for the run, when their programs are here (each script says where it
    // looks for them): a PostgreSQL server, for the tests of several servers and of real
    // sessions, and an InfluxDB 3 Core, for the agents' run of a question in InfluxQL. Then the
    // migrated databases each test file's own are copied from.
    globalSetup: [
      "../../scripts/postgres-test-server.mjs",
      "../../scripts/influxdb-test-server.mjs",
      "./test/support/template.ts",
    ],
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
        // A ClickHouse and a MariaDB server, for questions over several data sources on them and
        // tables read on in windows over each engine's values.
        test: {
          name: "engines",
          include: ENGINES,
          // A case asks each engine over and over, whole answers at a time.
          testTimeout: 180_000,
          globalSetup: [
            "../../scripts/clickhouse-test-server.mjs",
            "../../scripts/mariadb-test-server.mjs",
          ],
        },
      },
    ],
  },
});
