import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOutbound, OutboundError } from "../src/identity/outbound.ts";

/**
 * How long a request to a sign-in provider may take, by a clock the tests
 * move: one limit holds from looking its host up to the last byte of its
 * answer, for a request and for the check alone. The provider is a server
 * of the tests on this machine, and names are looked up by the tests.
 */

const LIMIT = 1000;

let base = "";
/** Requests that came, each with its answer to give. */
const came: ServerResponse[] = [];
const server = createServer((_request, response) => {
  came.push(response);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}/keys`;
});
afterAll(() => {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  came.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  for (const response of came) response.destroy();
});

/** Requests whose names are looked up when the test says so. */
function held() {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = () => {};
  const lookedUp = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const outbound = createOutbound({
    allowedHosts: [],
    loopbackHttp: true,
    timeoutMs: LIMIT,
    maxBytes: 1024,
    async lookup() {
      asked();
      await gate;
      return [{ address: "127.0.0.1", family: 4 }];
    },
  });
  return { outbound, lookedUp, release };
}

/** What `work` came to, once it has: nothing is waited for. */
function follow(work: Promise<unknown>) {
  const state: { ended: boolean; error: unknown } = { ended: false, error: null };
  const done = work.then(
    () => {
      state.ended = true;
    },
    (error: unknown) => {
      state.ended = true;
      state.error = error;
    },
  );
  return { state, done };
}

/** Lets what a real connection brings arrive: not a thing the tests' clock moves. */
async function until(holds: () => boolean): Promise<void> {
  while (!holds()) await new Promise((resolve) => setImmediate(resolve));
}

const timedOut = expect.objectContaining({
  problem: "timeout",
  host: "localhost",
  message: "localhost did not answer within 1 seconds.",
});

describe("a request to a sign-in provider", () => {
  const ways: [
    name: string,
    ask: (outbound: ReturnType<typeof createOutbound>) => Promise<unknown>,
  ][] = [
    ["a request", (outbound) => outbound.fetch(base)],
    ["the check alone", (outbound) => outbound.reach(base)],
  ];

  it.each(ways)("ends at its limit while its host is looked up: %s", async (_name, ask) => {
    const { outbound, lookedUp, release } = held();
    const { state, done } = follow(ask(outbound));
    await lookedUp;
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(state.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state).toEqual({ ended: true, error: timedOut });
    expect(state.error).toBeInstanceOf(OutboundError);
    // An address that comes after it is asked nothing.
    release();
    await done;
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(came).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("has one limit for looking up and answering, not one for each", async () => {
    const { outbound, lookedUp, release } = held();
    const { state, done } = follow(outbound.fetch(base));
    await lookedUp;
    await vi.advanceTimersByTimeAsync(LIMIT * 0.6);
    release();
    await until(() => came.length === 1);
    // It has begun to answer, and goes on for longer than is left.
    came[0]?.writeHead(200).write("half");
    await vi.advanceTimersByTimeAsync(LIMIT * 0.4 - 1);
    expect(state.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(state.error).toEqual(timedOut);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers within it, and leaves no timer behind", async () => {
    const { outbound, lookedUp, release } = held();
    const answer = outbound.fetch(base);
    await lookedUp;
    await vi.advanceTimersByTimeAsync(LIMIT * 0.6);
    release();
    await until(() => came.length === 1);
    came[0]?.writeHead(200, { "content-type": "text/plain" }).end("keys");
    const response = await answer;
    expect([response.status, await response.text()]).toEqual([200, "keys"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends when the sign-in it is for does, while its host is looked up", async () => {
    const { outbound, lookedUp, release } = held();
    const stop = new AbortController();
    const { state, done } = follow(outbound.fetch(base, { signal: stop.signal }));
    await lookedUp;
    stop.abort();
    await done;
    expect(state.error).toMatchObject({
      problem: "timeout",
      message: "localhost did not answer in time.",
    });
    release();
    expect(vi.getTimerCount()).toBe(0);
  });
});
