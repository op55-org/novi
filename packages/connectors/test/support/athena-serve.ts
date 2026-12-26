/**
 * Runs the Athena stand-in (`athena-standin.ts`) in a process of its own,
 * for the conformance suite, which measures what its own process holds and
 * whether its own timers keep time.
 *
 * Usage: node athena-serve.ts. Prints `{"port": n}` once it listens, and
 * stops on SIGTERM. Besides Athena's API it answers
 * `/stand-in/running?label=…`, the rows a run's query has read so far, or
 * null, and `/stand-in/problems`, what it was sent that no client sends.
 */
import { AthenaStandIn, json } from "./athena-standin.ts";
import { ServiceEngine } from "./trino-engine.ts";

const engine = await ServiceEngine.open();
const standIn = new AthenaStandIn({ engine });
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
