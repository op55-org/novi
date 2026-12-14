import { createConnectContext } from "../../src/context.ts";
import { sqliteDriver } from "../../src/drivers/sqlite/driver.ts";
import { hostedDriver } from "../../src/host/driver.ts";

// A parent that can be killed during one uninterruptible native call.
const source = await hostedDriver(sqliteDriver(), {
  entry: new URL("./host-engine.ts", import.meta.url),
  languages: [],
  configure: () => ({}),
}).connect({}, { ...createConnectContext(), resolveFile: async (path) => path });
const { version } = await source.test();
await source.run(
  { kind: "block" },
  {
    runId: "blocked",
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    reportRead: () => process.send?.(Number(version)),
  },
);
