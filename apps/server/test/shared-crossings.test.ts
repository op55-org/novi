import { afterEach, expect, it, vi } from "vitest";
import { executionWaiters, sharedExecutions } from "../src/db/schema.ts";
import { type Cluster, type ClusterServer, startCluster } from "./support/cluster.ts";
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
const looksAtClaims = (text: string) =>
  text.startsWith("select") && text.includes('from "shared_executions"');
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

it.each([
  { where: "on another server", server: 1 },
  { where: "on the same server", server: 0 },
])(
  "asks the source for a Refresh $where, where a run finds what was kept before it",
  async ({ server }) => {
    cluster = await startCluster(KEEPING);
    const on = cluster;
    const { query, ordinary, kept, look } = await aboutToFind(on);
    const refreshed = run(on, server, "admin", query, true);
    const executions = on.servers[0]?.novi.services.pipeline.executions;
    if (server === 1) await waitFor(async () => (await waiting(on)) === 1);
    else await waitFor(() => executions?.waiters === 2);
    look.release();
    expect((await ordinary).result?.computedAt).toBe(kept.result?.computedAt);
    const answer = await soon(refreshed, "the answer of the Refresh");
    expect(answer.error).toBeNull();
    expect(answer.result?.computedAt).not.toBe(kept.result?.computedAt);
    expect(on.source.received).toHaveLength(2);
  },
);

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

const WAITING = { servers: 2, statementLimit: 5, delayMs: 1 };

/** From now on: resolves once a run of `server` that left has told the others so, its last step. */
function cleanedUp(server: ClusterServer): () => Promise<void> {
  const told = vi.spyOn(server.signals, "publish");
  const done = () => told.mock.calls.some(([channel]) => channel === "novi_executions");
  return () => soon(waitFor(done), "the end of the run that left");
}

it("answers a run that waits on another server where the one before it left as it began to wait", async () => {
  cluster = await startCluster({ ...WAITING, signals: "bus" });
  const on = cluster;
  const second = on.servers[1];
  if (!second) throw new Error("No server.");
  const { executions } = second.novi.services.pipeline;
  const query = on.byRegion();
  const gate = opening();
  on.source.hold = () => gate.promise;
  try {
    const runner = run(on, 0, "analyst", query);
    await waitFor(() => on.source.running === 1);
    const writing = second.stage.hold((text) => text.startsWith('insert into "execution_waiters"'));
    const reader = await open(on, 1, "analyst", query);
    await writing.reached;
    await reader.cancel();
    await waitFor(() => executions.waiters === 0);
    const newer = run(on, 1, "admin", query);
    await waitFor(async () => (await waiting(on)) === 1);
    const gone = cleanedUp(second);
    writing.release();
    await gone();
    expect(await waiting(on)).toBe(1);
    gate.open();
    expect((await runner).error).toBeNull();
    expect((await soon(newer, "the answer of the run that waits")).error).toBeNull();
    expect(on.source.received).toHaveLength(1);
  } finally {
    gate.open();
  }
});

it("tells the runner of a run that began to wait as the row of the one before it was removed", async () => {
  cluster = await startCluster({ ...WAITING, signals: "bus" });
  const on = cluster;
  const second = on.servers[1];
  if (!second) throw new Error("No server.");
  const query = on.byRegion();
  const gate = opening();
  on.source.hold = () => gate.promise;
  try {
    const runner = run(on, 0, "analyst", query);
    await waitFor(() => on.source.running === 1);
    const reader = await open(on, 1, "analyst", query);
    await waitFor(async () => (await waiting(on)) === 1);
    const removing = second.stage.hold((text) =>
      text.startsWith('delete from "execution_waiters"'),
    );
    const gone = cleanedUp(second);
    await reader.cancel();
    await removing.reached;
    // The newer run finds the row there, and looks at the claim once it waits.
    const look = second.stage.hold(looksAtClaims);
    const newer = run(on, 1, "admin", query);
    await look.reached;
    look.release();
    removing.release();
    await gone();
    expect(await waiting(on)).toBe(1);
    gate.open();
    expect((await runner).error).toBeNull();
    expect((await soon(newer, "the answer of the run that waits")).error).toBeNull();
    // The last to leave takes the row along.
    await waitFor(async () => (await waiting(on)) === 0);
  } finally {
    gate.open();
  }
});

it("gives a run no outcome read before it began to wait", async () => {
  cluster = await startCluster(WAITING);
  const on = cluster;
  const second = on.servers[1];
  if (!second) throw new Error("No server.");
  const { executions } = second.novi.services.pipeline;
  const query = on.byRegion();
  const before = opening();
  const after = opening();
  on.source.hold = () => before.promise;
  // The run that waits looks as it begins to, which is held throughout, and then at intervals.
  const begins = second.stage.hold(looksAtClaims);
  const looks = second.stage.hold(looksAtClaims);
  try {
    const earlier = run(on, 0, "analyst", query);
    await waitFor(() => on.source.running === 1);
    const reader = await open(on, 1, "analyst", query);
    await begins.reached;
    await looks.reached;
    before.open();
    const ended = await earlier;
    expect(ended.error).toBeNull();
    // It reads how that ended, and leaves before it hears of it.
    const answer = second.stage.holdAnswer(looksAtClaims);
    looks.release();
    await answer.reached;
    await reader.cancel();
    await waitFor(async () => executions.waiters === 0 && (await waiting(on)) === 0);
    on.source.hold = () => after.promise;
    const runner = run(on, 0, "analyst", query);
    await waitFor(() => on.source.running === 1);
    const newer = run(on, 1, "admin", query);
    await waitFor(async () => (await waiting(on)) === 1);
    answer.release();
    await waiting(on);
    after.open();
    const { result } = await runner;
    const given = await soon(newer, "the answer of the run that waits");
    expect(result?.computedAt).not.toBe(ended.result?.computedAt);
    expect(given.result?.computedAt).toBe(result?.computedAt);
    expect(on.source.received).toHaveLength(2);
  } finally {
    begins.release();
    before.open();
    after.open();
  }
});
