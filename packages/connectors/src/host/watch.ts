import { workerData } from "node:worker_threads";

// A synchronous engine call can block the host's main thread, including
// its disconnect handler. Check from a separate thread in that process.
// The original parent id comes from the server, even if it died at spawn.
const { parent, bytes } = workerData as { parent: number; bytes: number };
function check(): void {
  if (process.ppid !== parent || process.memoryUsage.rss() > bytes) {
    process.kill(process.pid, "SIGKILL");
  }
}
check();
setInterval(check, 100);
