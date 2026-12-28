import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { DataDirectoryError, openDataDirectory } from "../../src/platform/data-dir.ts";
import { createLogger } from "../../src/platform/logger.ts";

/**
 * A second process for the data directory's lock tests:
 * `node lock-holder.ts <dir> <options as JSON>`. It prints `HELD` once it
 * holds the lock, or `REFUSED` and exits with 3; it gives the lock up and
 * exits on SIGTERM. Its log lines go to standard output.
 *
 * Beyond the lock's own options: `pid` writes that process id into its
 * lock in place of its own (a process in another container, where both are
 * process 1); `work` makes it write a line to `work.log` in the directory
 * every 10 ms, each after `held()`, as a server's statements are, stamped
 * with when it asked: a process stopped between the answer and its write
 * still writes that line, and was told rightly.
 */

const [dir, text = "{}"] = process.argv.slice(2);
if (dir === undefined) throw new Error("Give the data directory.");
const { pid, work, ...options } = JSON.parse(text) as Record<string, unknown>;
if (typeof pid === "number") Object.defineProperty(process, "pid", { value: pid });
const logger = createLogger({ level: "info" });
try {
  const directory = await openDataDirectory(dir, [Buffer.alloc(32, 1)], logger, options);
  process.stdout.write("HELD\n");
  process.on("SIGTERM", () => {
    void directory.release().then(() => process.exit(0));
  });
  if (work === true) {
    const loop = async () => {
      const asked = Date.now();
      await directory.held();
      await appendFile(join(dir, "work.log"), `${asked}\n`);
      setTimeout(() => void loop().catch(() => {}), 10);
    };
    void loop().catch(() => {});
  }
  setInterval(() => {}, 60_000);
} catch (error) {
  if (!(error instanceof DataDirectoryError)) throw error;
  process.stdout.write(`REFUSED ${error.message}\n`);
  process.exit(3);
}
