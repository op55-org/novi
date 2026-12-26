import { createPublicKey } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { fixtureScript } from "./snowflake-fixture.ts";
import { startStandIn } from "./snowflake-standin.ts";

/**
 * The stand-in for Snowflake with the conformance suite's fixture, on a
 * thread of its own: the suite measures what the thread of the driver
 * holds, which must not be the rows the stand-in makes. It is told a run's
 * tag and answers whether the run's statement still runs.
 */

/** What the thread is started with. */
export interface WorkerData {
  account: string;
  user: string;
  publicKeyPem: string;
  warehouse: string;
  database: string;
}

const data = workerData as WorkerData;
const standIn = await startStandIn({
  account: data.account,
  user: data.user,
  publicKeys: [createPublicKey(data.publicKeyPem)],
  warehouses: [data.warehouse],
  databases: [data.database],
  script: fixtureScript(data.database),
});
parentPort?.on("message", ({ ask, tag }: { ask: number; tag: string }) => {
  parentPort?.postMessage({ ask, running: standIn.stateOf(tag) === "running" });
});
parentPort?.postMessage({ origin: standIn.origin });
