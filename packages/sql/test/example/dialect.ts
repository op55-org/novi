import { type Dialect, postgres } from "../../src/index.ts";

/**
 * The example engine's dialect (`docs/extending.md`, "Adding a data source
 * engine"): an engine whose SQL is PostgreSQL's, written as one from
 * outside this package would be, from its entry point alone. It writes
 * every statement as PostgreSQL's dialect does, under an id of its own.
 * `example.test.ts` holds it to the entry point, and its statements to
 * PostgreSQL's, which the shared suites run.
 */
export const example: Dialect = { ...postgres, id: "example", displayName: "Example" };
