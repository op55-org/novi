import { hasPostgres } from "./support/postgres.ts";
import { activity, columnsHeldOn, every } from "./support/sql-columns.ts";

// PGlite is PostgreSQL, over the same driver: it stands in where there is no server.
const server = hasPostgres ? "postgres" : "pglite";

activity(["sqlite", server]);
columnsHeldOn("sqlite", every);
columnsHeldOn(server, every);
