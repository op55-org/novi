import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./pglite-server.ts", import.meta.url));

/** Starts PGlite's server with `fixture` loaded; resolves with its port and the process. */
export function startPglite(fixture: string): Promise<{ port: number; child: ChildProcess }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", helper, fixture], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const line = output.split("\n")[0];
      if (output.includes("\n") && line !== undefined) {
        resolve({ port: (JSON.parse(line) as { port: number }).port, child });
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`PGlite exited with ${code}`)));
  });
}
