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

/**
 * A run of the first server that found nothing kept, and is about to look once
 * more, having claimed the statement: the second server kept its result
 * meanwhile. `before` is done just before the claim.
 */
async function aboutToFind(on: Cluster, before: () => Promise<unknown> = async () => {}) {
  const [first] = on.servers;
  if (!first) throw new Error("No server.");
  const query = on.byRegion();
  const claim = first.stage.hold(claiming);
  const ordinary = run(on, 0, "analyst", query);
  await claim.reached;
  const kept = await run(on, 1, "admin", query);
  expect(kept.error).toBeNull();
  await before();
  const look = first.stage.hold(
    (text) => text.startsWith("select") && text.includes('from "stored_results"'),
  );
  claim.release();
  await look.reached;
  return { query, ordinary, kept, look };
}

const KEEPING = { servers: 2, statementLimit: 5, delayMs: 1, cacheTtlSeconds: 600 };

it("asks the source for a Refresh where the run it waits for finds what was kept before it", async () => {
  cluster = await startCluster(KEEPING);
  const on = cluster;
  const { query, ordinary, kept, look } = await aboutToFind(on);
  const refreshed = run(on, 1, "admin", query, true);
  await waitFor(async () => (await waiting(on)) === 1);
  look.release();
  expect((await ordinary).result?.computedAt).toBe(kept.result?.computedAt);
  const answer = await soon(refreshed, "the answer of the Refresh");
  expect(answer.error).toBeNull();
  expect(answer.result?.computedAt).not.toBe(kept.result?.computedAt);
  expect(on.source.received).toHaveLength(2);
});

it("keeps what was learned of a statement's memory where a run finds its result kept", async () => {
  cluster = await startCluster(KEEPING);
  const on = cluster;
  // As a Refresh leaves the claim whose result had no room, and which was then refused.
  const { ordinary, kept, look } = await aboutToFind(on, () =>
    on.db.update(sharedExecutions).set({ status: "abandoned", reserved: true }),
  );
  look.release();
  expect((await ordinary).result?.computedAt).toBe(kept.result?.computedAt);
  const [claim] = await on.db.select().from(sharedExecutions);
  expect([claim?.status, claim?.reserved]).toEqual(["abandoned", true]);
});
