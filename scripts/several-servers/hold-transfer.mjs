// Loaded into a Novi server process by `several-servers.mjs` (node --import),
// for its `own-disks` check only. While the file <dir>/hold-transfer exists,
// a finished working copy being copied into the folder servers share waits
// once its last byte is written, before it is flushed and closed, after
// writing <dir>/held-transfer-<pid>: the check can suspend or kill a server
// in the middle of putting a copy there. Without NOVI_SEVERAL_SERVERS_HOLD it
// changes nothing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const dir = process.env.NOVI_SEVERAL_SERVERS_HOLD;
if (dir) {
  const hold = `${dir}/hold-transfer`;
  const open = fs.promises.open;
  fs.promises.open = async function held(path, flags, ...rest) {
    const handle = await open.call(this, path, flags, ...rest);
    if (flags === "w" && /\/work-[^/]+\.duckdb$/.test(String(path)) && fs.existsSync(hold)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        fs.writeFileSync(`${dir}/held-transfer-${process.pid}`, String(path));
        while (fs.existsSync(hold)) await new Promise((done) => setTimeout(done, 50));
        return sync();
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
}
