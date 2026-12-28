import { readFileSync } from "node:fs";
import { platform } from "node:os";
import { expect, it, vi } from "vitest";
import { createConnectContext } from "../src/context.ts";
import { OUT_OF_MEMORY } from "../src/host/process.ts";
import {
  type EngineEnd,
  EngineRestarted,
  executionFailure,
  hostedDriver,
  readExecutionFailure,
  sqliteDriver,
} from "../src/index.ts";

/** What stands in for Linux's count of processes ended for want of memory. */
const system = vi.hoisted(() => ({ ended: 0 }));
vi.mock("../src/host/memory.ts", async (original) => ({
  ...(await original<object>()),
  endedForMemory: () => system.ended,
}));

const connect = (ends: EngineEnd[] = []) =>
  hostedDriver(sqliteDriver(), {
    entry: new URL("./support/host-engine.ts", import.meta.url),
    languages: [],
    configure: () => ({}),
  }).connect(
    {},
    {
      ...createConnectContext(),
      resolveFile: async (path) => path,
      engineEnded: (end) => void ends.push(end),
    },
  );

it("tells an end by the system for want of memory from any other, and starts another", async () => {
  const ends: EngineEnd[] = [];
  const connection = await connect(ends);
  const pid = async () => Number((await connection.test()).version);
  try {
    process.kill(await pid(), "SIGKILL");
    await vi.waitFor(() => expect(ends).toMatchObject([{ cause: "ended" }]));
    const next = await pid();
    system.ended++;
    process.kill(next, "SIGKILL");
    await vi.waitFor(() => expect(ends).toMatchObject([{ cause: "ended" }, { cause: "memory" }]));
    expect(await pid()).not.toBe(next);
  } finally {
    await connection.close();
  }
});

it("says what was running that the server's memory ran out, and only then", async () => {
  const ends: EngineEnd[] = [];
  const connection = await connect(ends);
  /** What a statement that never answers is ended with when its process is killed. */
  const ended = async (forMemory: boolean) => {
    const pid = Number((await connection.test()).version);
    const running = connection
      .run(
        { kind: "hang" },
        {
          runId: "a",
          signal: new AbortController().signal,
          timeoutMs: 60_000,
          maxRows: 1,
          maxBytes: 1_000,
        },
      )
      .then(
        () => "",
        (error: Error) => error.message,
      );
    // The process has the statement once it answers what was asked after it.
    await connection.test();
    if (forMemory) system.ended++;
    process.kill(pid, "SIGKILL");
    return running;
  };
  try {
    expect(await ended(false)).toMatch(/engine was restarted. Run the question again/);
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    expect(await ended(true)).toBe(OUT_OF_MEMORY);
    // Those who wait for it on another server read the same.
    const told = executionFailure(new EngineRestarted(OUT_OF_MEMORY));
    expect(readExecutionFailure(told).message).toBe(OUT_OF_MEMORY);
  } finally {
    await connection.close();
  }
});

it.runIf(platform() === "linux")("asks the system to end it before the server", async () => {
  const connection = await connect();
  try {
    const { version } = await connection.test();
    expect(readFileSync(`/proc/${version}/oom_score_adj`, "utf8").trim()).toBe("1000");
  } finally {
    await connection.close();
  }
});
