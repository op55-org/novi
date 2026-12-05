import { DataDirectoryError, openDataDirectory } from "../../src/platform/data-dir.ts";
import { createLogger } from "../../src/platform/logger.ts";

/**
 * A second process for the data directory's lock tests:
 * `node lock-holder.ts <dir> <options as JSON>`. It prints `HELD` once it
 * holds the lock, or `REFUSED` and exits with 3; it gives the lock up and
 * exits on SIGTERM. Its log lines go to standard output.
 */

const [dir, options = "{}"] = process.argv.slice(2);
if (dir === undefined) throw new Error("Give the data directory.");
const logger = createLogger({ level: "info" });
try {
  const directory = await openDataDirectory(
    dir,
    [Buffer.alloc(32, 1)],
    logger,
    JSON.parse(options),
  );
  process.stdout.write("HELD\n");
  process.on("SIGTERM", () => {
    void directory.release().then(() => process.exit(0));
  });
  setInterval(() => {}, 60_000);
} catch (error) {
  if (!(error instanceof DataDirectoryError)) throw error;
  process.stdout.write(`REFUSED ${error.message}\n`);
  process.exit(3);
}
