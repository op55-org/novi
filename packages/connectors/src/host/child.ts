import { Worker } from "node:worker_threads";
import { Channel } from "./channel.ts";
import { endFirst } from "./memory.ts";

// Before anything of the engine is loaded, which is what takes memory.
endFirst();

// Never wait for native work to finish once the server has gone.
const quit = () => process.kill(process.pid, "SIGKILL");
process.on("disconnect", quit);
const [, , entry, parent, bytes] = process.argv;
if (!entry || !process.connected) throw new Error("An engine host needs its server.");
const watch = new Worker(new URL("./watch.ts", import.meta.url), {
  workerData: { parent: Number(parent), bytes: Number(bytes) },
});
watch.on("exit", quit);
const channel = new Channel((message) => {
  process.send?.(message, (error) => {
    if (error) quit();
  });
});
// Only the registration supplies the module. No request can name a module
// to load, a setting to inherit, or a method outside its own contract.
const engine = await import(entry);
const methods = engine.default(channel);
process.on("message", (message: Parameters<typeof channel.receive>[0]) => {
  channel.receive(message, methods).catch(quit);
});
