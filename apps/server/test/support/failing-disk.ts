import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { sql } from "drizzle-orm";
import { loadConfig } from "../../src/config.ts";
import { createLogger } from "../../src/platform/logger.ts";
import { openRuntime } from "../../src/runtime.ts";

/**
 * A process for `embedded-disk.test.ts`: opens the installation in the
 * folder it is given, and has the next sync by the function it is given
 * fail as it saves (`fsync`), or as PostgreSQL's checkpoint asks
 * (`fsyncSync`). Says "opened", and "answered" if it is.
 */
const [folder, name] = process.argv.slice(2);
const NOVI_SECRET_KEY = Buffer.alloc(32, 3).toString("base64");
const config = loadConfig({ NOVI_DATA_DIR: folder, NOVI_SECRET_KEY });
const { database } = await openRuntime(config, createLogger({ level: "info" }));
console.log("opened");
const failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
const { fsync, fsyncSync } = fs;
if (name === "fsync") {
  fs.fsync = Object.assign((_: number, done: fs.NoParamCallback) => {
    fs.fsync = fsync;
    done(failure);
  }, fsync);
} else {
  fs.fsyncSync = () => {
    fs.fsyncSync = fsyncSync;
    throw failure;
  };
}
syncBuiltinESMExports();
await database.db
  .execute(name === "fsync" ? sql`insert into work_first (k) values (1)` : sql`checkpoint`)
  .finally(() => console.log("answered"));
