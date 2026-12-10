// Loaded into a Novi server process by `several-servers.mjs` (node --import),
// for its `synced` check only. While the file <dir>/hold exists, renaming a
// working copy (publishing it) waits, after writing <dir>/held-<pid>: the
// check can suspend a server between finishing a copy and publishing it.
// While <dir>/hold-tables exists, the first read of a copy's declaration
// after this server published it (the copy's tables being read) waits, after
// writing <dir>/held-tables-<pid>: the check can suspend a server between
// publishing and reading the copy's tables. Without NOVI_SEVERAL_SERVERS_HOLD
// it changes nothing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const dir = process.env.NOVI_SEVERAL_SERVERS_HOLD;
if (dir) {
  const waitWhile = async (path) => {
    while (fs.existsSync(path)) await new Promise((done) => setTimeout(done, 50));
  };
  /** The declaration of the copy this server last published, while hold-tables is there. */
  let published = null;
  const rename = fs.promises.rename;
  fs.promises.rename = async function held(from, to) {
    if (String(from).includes("work-") && fs.existsSync(`${dir}/hold`)) {
      fs.writeFileSync(`${dir}/held-${process.pid}`, `${from} -> ${to}\n`);
      await waitWhile(`${dir}/hold`);
    }
    const result = await rename.call(this, from, to);
    if (String(from).includes("work-") && fs.existsSync(`${dir}/hold-tables`)) {
      published = `${to}.json`;
    }
    return result;
  };
  const readFile = fs.promises.readFile;
  fs.promises.readFile = async function held(path, ...rest) {
    if (published !== null && String(path) === published && fs.existsSync(`${dir}/hold-tables`)) {
      published = null;
      fs.writeFileSync(`${dir}/held-tables-${process.pid}`, `${path}\n`);
      await waitWhile(`${dir}/hold-tables`);
    }
    return readFile.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
}
