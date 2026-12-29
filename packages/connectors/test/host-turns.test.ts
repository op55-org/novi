import { channel } from "node:diagnostics_channel";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createConnectContext } from "../src/context.ts";
import { IdleHosts } from "../src/host/idle.ts";
import { hostedDriver, type StopOutcome, sqliteDriver } from "../src/index.ts";
import { TEST_RUN } from "./support/run-id.ts";

/** What stands in for the machine's processors. */
const machine = vi.hoisted(() => ({ one: true }));
vi.mock("../src/host/memory.ts", async (original) => ({
  ...(await original<object>()),
  oneProcessor: () => machine.one,
}));

/** Processes begun since the test did. */
let begun = 0;
let close: (() => Promise<void>) | undefined;
const hosts = channel("novi.engine.host");
const count = () => void begun++;

/** A source of three processes, each of which waits as it starts until the test lets it go on. */
async function source() {
  begun = 0;
  hosts.subscribe(count);
  const starting: (() => void)[] = [];
  let arrived = () => {};
  const connection = await hostedDriver(sqliteDriver(), {
    entry: new URL("./support/host-engine.ts", import.meta.url),
    languages: [],
    configure: () => ({ exclusive: 3 }),
    idle: new IdleHosts(() => Number.POSITIVE_INFINITY),
  }).connect(
    {},
    {
      ...createConnectContext(),
      resolveFile: (path) =>
        path === "file"
          ? new Promise((resolve) => {
              starting.push(() => resolve(path));
              arrived();
            })
          : Promise.resolve(path),
    },
  );
  close = () => connection.close();
  return {
    /** Resolves once so many processes wait to go on. */
    waiting: (processes: number) =>
      new Promise<void>((resolve) => {
        arrived = () => {
          if (starting.length === processes) resolve();
        };
        arrived();
      }),
    goOn() {
      for (const next of starting.splice(0)) next();
    },
    /** A statement whose rows stay unread, so that its process stays taken. */
    ask() {
      const cancel = new AbortController();
      const stops: Promise<StopOutcome>[] = [];
      const answer = connection.run(
        { kind: "ok" },
        {
          runId: TEST_RUN,
          timeoutMs: 60_000,
          signal: cancel.signal,
          lingering: (stop) => stops.push(stop),
        },
      );
      return { answer, stops, cancel: () => cancel.abort() };
    },
  };
}

afterEach(async () => {
  hosts.unsubscribe(count);
  await close?.();
  close = undefined;
});

it.each([
  { one: true, together: 1 },
  { one: false, together: 2 },
])("starts $together at once for two runs where one processor is $one", async (each) => {
  machine.one = each.one;
  const { ask, goOn, waiting } = await source();
  const runs = [ask(), ask()];
  await waiting(each.together);
  expect(begun).toBe(each.together);
  goOn();
  // The first has its answer, and is still at work as the second starts.
  const first = await runs[0]?.answer;
  if (each.one) {
    await waiting(1);
    goOn();
  }
  const second = await runs[1]?.answer;
  expect(second?.engineId).not.toBe(first?.engineId);
  expect(begun).toBe(2);
});

it("lets a run cancelled as it waits for another's start leave, and the next go on where that start ends", async () => {
  machine.one = true;
  const { ask, goOn, waiting } = await source();
  const [first, second, third] = [ask(), ask(), ask()];
  await waiting(1);
  second.cancel();
  await expect(second.answer).rejects.toMatchObject({ code: "query-cancelled" });
  // Its place is given back while the first still starts, and the third still waits for that one.
  await expect(second.stops[0]).resolves.toEqual({ confirmed: true });
  await setImmediate();
  expect(begun).toBe(1);
  first.cancel();
  await expect(first.answer).rejects.toMatchObject({ code: "query-cancelled" });
  // The first process never went on: what waits now is the third's.
  await waiting(2);
  goOn();
  expect((await third.answer).engineId).toMatch(/^\d+$/);
  expect(begun).toBe(2);
});
