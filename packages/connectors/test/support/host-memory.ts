import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import duckdb from "../../src/drivers/duckdb/engine.ts";
import sqlite from "../../src/drivers/sqlite/engine.ts";
import type { Channel } from "../../src/host/channel.ts";
import type { ServerCalls, Source } from "../../src/host/protocol.ts";

/** Measure the real engine's live heap between pulls, in the process holding the cursor. */
export default function measured(server: Channel<ServerCalls>): Source {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  let source: Source;
  return {
    connect(config, session, settings) {
      source = (config.engine === "sqlite" ? sqlite : duckdb)(server);
      return source.connect(config, session, settings);
    },
    async test() {
      collect();
      await new Promise((resolve) => setImmediate(resolve));
      collect();
      return { version: String(process.memoryUsage().heapUsed) };
    },
    run: (...args) => source.run(...args),
    next: (...args) => source.next(...args),
    stop: (...args) => source.stop(...args),
    list: (...args) => source.list(...args),
    close: () => source.close(),
  };
}
