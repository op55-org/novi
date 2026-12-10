// Loaded into a Novi server process by `several-servers.mjs` (node --import),
// for its `synced` check only: while the file <dir>/hold exists, renaming a
// working copy (publishing it) waits, after writing <dir>/held-<pid>. So the
// check can suspend a server exactly between finishing a copy and publishing
// it. Without NOVI_SEVERAL_SERVERS_HOLD it changes nothing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const dir = process.env.NOVI_SEVERAL_SERVERS_HOLD;
if (dir) {
  const rename = fs.promises.rename;
  fs.promises.rename = async function held(from, to) {
    if (String(from).includes("work-") && fs.existsSync(`${dir}/hold`)) {
      fs.writeFileSync(`${dir}/held-${process.pid}`, `${from} -> ${to}\n`);
      while (fs.existsSync(`${dir}/hold`)) await new Promise((done) => setTimeout(done, 50));
    }
    return rename.call(this, from, to);
  };
  syncBuiltinESMExports();
}
