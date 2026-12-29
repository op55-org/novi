import { afterEach, expect, it, vi } from "vitest";
import { executionWaiters, sharedExecutions } from "../src/db/schema.ts";
import { type Cluster, startCluster } from "./support/cluster.ts";
import { nearExpiry, open, run } from "./support/cluster-runs.ts";
import { opening, soon, waitFor } from "./support/waiting.ts";

/**
 * Runs of one statement that cross: one that comes as another leaves or ends,
 * on the server that runs the statement and on one that waits for it. Each
 * order is staged by holding a statement of one server (`support/stage.ts`),
 * as a slow answer of the database would. A run that is never answered is
 * given up after ten seconds (`soon`).
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
});

const claiming = (text: string) => text.startsWith('insert into "shared_executions"');
const waiting = async (on: Cluster) => (await on.db.select().from(executionWaiters)).length;

it("leaves no claim that nobody runs where a refresh meets an execution its server's runs have left", async () => {
  cluster = await startCluster({
    servers: 2,
    statementLimit: 5,
    delayMs: 1,
    cacheTtlSeconds: 600,
    signals: "bus",
  });
  const on = cluster;
  const [server] = on.servers;
  if (!server) throw new Error("No server.");
  const { executions } = server.novi.services.pipeline;
  const status = async () => (await on.db.select().from(sharedExecutions))[0]?.status;
  const query = on.byRegion();
  expect((await run(on, 0, "analyst", query)).error).toBeNull();
  await nearExpiry(on);
  const gate = opening();
  const told = opening();
  try {
    // A read starts a refresh, whose claim is long on its way.
    const refresh = server.stage.hold(claiming);
    expect((await run(on, 0, "admin", query)).result?.fromCache).toBe(true);
    await refresh.reached;
    // Somebody presses Refresh here and leaves; the statement goes on for the other server's run.
    on.source.hold = () => gate.promise;
    const reader = await open(on, 0, "analyst", query, true);
    await waitFor(() => on.source.running === 1);
    const other = run(on, 1, "admin", query, true);
    await waitFor(async () => (await waiting(on)) === 1);
    await reader.cancel();
    await waitFor(() => executions.waiters === 0);
    // It ends, and its server is still telling the others so as the refresh gets its claim.
    const publish = server.signals.publish;
    vi.spyOn(server.signals, "publish").mockImplementation(async (channel, payload) => {
      if (channel === "novi_executions") await told.promise;
      await publish(channel, payload);
    });
    gate.open();
    await waitFor(async () => (await status()) === "done");
    refresh.release();
    await waitFor(async () => (await status()) !== "done");
    told.open();
    expect((await soon(other, "the answer of the run that waited")).error).toBeNull();
    const next = run(on, 1, "analyst", query, true);
    expect((await soon(next, "the answer of the next Refresh")).error).toBeNull();
  } finally {
    gate.open();
    told.open();
  }
});
