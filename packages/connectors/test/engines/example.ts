import { exampleDriver } from "../example/driver.ts";
import type { ConformanceDescriptor } from "../support/conformance.ts";
import { conformanceOn, pgliteFixture } from "./postgres.ts";

/**
 * The example engine's part in the drivers' tests (`test/example/`): an
 * engine of PostgreSQL's protocol and SQL, on PostgreSQL's PGlite fixture,
 * expected to do what the PostgreSQL driver does there but list foreign
 * keys and resume a listing, which it declares it does not.
 */
export const EXAMPLE: ConformanceDescriptor = {
  id: "example",
  speaks: "postgres",
  instances: [
    {
      name: "Example",
      start: async () => ({
        ...(await conformanceOn(await pgliteFixture(), false)),
        driver: exampleDriver(),
      }),
    },
  ],
};
