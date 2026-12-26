// Loaded into a Novi server process by `several-servers.mjs` (node --import),
// for its `own-disks` check only. While the file <dir>/hold-transfer exists,
// a finished working copy being copied into the folder servers share waits
// half way through a piece, before its last bytes are written, after writing
// <dir>/held-transfer-<pid>: the check can suspend or kill a server in the
// middle of putting a copy there. Without NOVI_SEVERAL_SERVERS_HOLD it
// changes nothing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const dir = process.env.NOVI_SEVERAL_SERVERS_HOLD;
if (dir) {
  const hold = `${dir}/hold-transfer`;
  const open = fs.promises.open;
  fs.promises.open = async function held(path, flags, ...rest) {
    const handle = await open.call(this, path, flags, ...rest);
    if (flags === "w" && /\/work-[^/]+\.duckdb$/.test(String(path))) {
      const append = handle.appendFile.bind(handle);
      handle.appendFile = async (piece) => {
        if (!fs.existsSync(hold)) return append(piece);
        const half = Math.floor(piece.length / 2);
        await append(piece.subarray(0, half));
        fs.writeFileSync(`${dir}/held-transfer-${process.pid}`, String(path));
        while (fs.existsSync(hold)) await new Promise((done) => setTimeout(done, 50));
        return append(piece.subarray(half));
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
}
