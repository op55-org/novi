/**
 * Runs the Trino stand-in (`trino-standin.ts`) in a process of its own, for
 * the conformance suite, which measures what its own process holds and
 * whether its own timers keep time.
 *
 * Usage: node trino-serve.ts. Prints `{"port": n}` once it listens, and
 * stops on SIGTERM. Besides Trino's protocol it answers
 * `/stand-in/running?label=…`, the rows a run's statement has read so far, or
 * null, and `/stand-in/problems`, what it was sent that no client sends.
 */
import { ServiceEngine } from "./trino-engine.ts";
import { json, TrinoStandIn } from "./trino-standin.ts";

const engine = await ServiceEngine.open();
const standIn = new TrinoStandIn({ engine, columnsWithRows: true });
standIn.script = ({ path }, reply) => {
  const url = new URL(path, "http://stand-in");
  if (url.pathname === "/stand-in/running") {
    json(reply, standIn.running(url.searchParams.get("label") ?? ""));
    return true;
  }
  if (url.pathname === "/stand-in/problems") {
    json(reply, standIn.problems);
    return true;
  }
  // Requests are not kept: a suite sends hundreds of thousands of rows through them.
  standIn.received.length = 0;
  return false;
};
const port = await standIn.start();
process.stdout.write(`${JSON.stringify({ port })}\n`);
process.on("SIGTERM", () => {
  void standIn.stop().finally(() => {
    engine.close();
    process.exit(0);
  });
});
