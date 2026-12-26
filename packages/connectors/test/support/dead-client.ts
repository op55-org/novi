import { postgresDriver } from "../../src/index.ts";
import { contextFor } from "./languages.ts";
import { TEST_RUN } from "./run-id.ts";

/**
 * A client that dies with a statement running, for the PostgreSQL server
 * tests: `node dead-client.ts`, with the connection's settings as JSON on
 * standard input, opens the driver, starts a statement of an hour, prints
 * `RUNNING`, and waits to be killed.
 */

let input = "";
for await (const chunk of process.stdin) input += String(chunk);
const connection = await postgresDriver().connect(JSON.parse(input), contextFor("postgres"));
const running = connection.run(
  { kind: "sql", text: "SELECT pg_sleep(3600) AS novi_dead_client", params: [] },
  { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 4_000_000 },
);
process.stdout.write("RUNNING\n");
await running;
