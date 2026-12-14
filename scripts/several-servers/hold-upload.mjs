// Loaded by the upload recovery check alone. Stop after a partial write
// (receiving or assembling), or after the copy is renamed before commit.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const dir = process.env.NOVI_HOLD_UPLOAD;
if (dir) {
  const hold = async (file) => {
    fs.writeFileSync(`${dir}/held-${process.pid}`, file);
    await new Promise(() => {});
  };
  const open = fs.promises.open;
  fs.promises.open = async function (path, ...args) {
    const handle = await open.call(this, path, ...args);
    if (String(path).includes("/uploads/") && fs.existsSync(`${dir}/write`)) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (chunk) => {
        await write(chunk.subarray(0, 1));
        await hold(path);
      };
    }
    return handle;
  };
  const rename = fs.promises.rename;
  fs.promises.rename = async function (from, to) {
    await rename.call(this, from, to);
    if (String(from).includes("work-") && fs.existsSync(`${dir}/publish`)) await hold(to);
  };
  syncBuiltinESMExports();
}
