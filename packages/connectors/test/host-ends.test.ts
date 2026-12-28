import { readFileSync } from "node:fs";
import { platform } from "node:os";
import { expect, it, vi } from "vitest";
import { createConnectContext } from "../src/context.ts";
import { type EngineEnd, hostedDriver, sqliteDriver } from "../src/index.ts";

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

it.runIf(platform() === "linux")("is ended by the system before the server is", async () => {
  const connection = await connect();
  try {
    const { version } = await connection.test();
    expect(readFileSync(`/proc/${version}/oom_score_adj`, "utf8").trim()).toBe("1000");
  } finally {
    await connection.close();
  }
});
