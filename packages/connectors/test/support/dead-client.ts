import { postgresDriver, sqlserverDriver } from "../../src/index.ts";
import { contextFor } from "./languages.ts";
import { TEST_RUN } from "./run-id.ts";

/**
 * A client that dies with a statement running, for the tests on servers:
 * `node dead-client.ts`, with an engine's id, a connection's settings, and
 * a statement as JSON on standard input, opens the driver, starts the
 * statement, prints `RUNNING`, and waits to be killed.
 */

const DRIVERS = { postgres: postgresDriver, sqlserver: sqlserverDriver };

let input = "";
for await (const chunk of process.stdin) input += String(chunk);
const { engine, settings, text } = JSON.parse(input);
const driver = DRIVERS[engine as keyof typeof DRIVERS]();
const connection = await driver.connect(settings, contextFor(engine));
const running = connection.run(
  { kind: "sql", text, params: [], kinds: [] },
  { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 4_000_000 },
);
process.stdout.write("RUNNING\n");
await running;
