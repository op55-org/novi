// Loaded into a server by several-servers.mjs (`--import`, with
// `--expose-gc`) for a check that measures what the process holds. Every
// 100 ms it collects garbage and writes to the file `NOVI_SS_HEAP` names,
// in megabytes: the heap and the memory outside it after that collection,
// and the resident size, now and at their peaks since the last SIGUSR2
// (which a check sends just before its load). Checks only.
import { renameSync, writeFileSync } from "node:fs";

const file = process.env.NOVI_SS_HEAP;
const collect = globalThis.gc;
if (file && typeof collect === "function") {
  const MB = 1024 * 1024;
  const now = () => {
    collect();
    const usage = process.memoryUsage();
    return {
      heapMb: Math.round(usage.heapUsed / MB),
      externalMb: Math.round(usage.external / MB),
      rssMb: Math.round(usage.rss / MB),
    };
  };
  let peak = now();
  process.on("SIGUSR2", () => {
    peak = now();
  });
  setInterval(() => {
    const current = now();
    peak = {
      heapMb: Math.max(peak.heapMb, current.heapMb),
      externalMb: Math.max(peak.externalMb, current.externalMb),
      rssMb: Math.max(peak.rssMb, current.rssMb),
    };
    // Put in place whole: a check may read it at any time.
    writeFileSync(`${file}.next`, JSON.stringify({ now: current, peak }));
    renameSync(`${file}.next`, file);
  }, 100).unref();
}
