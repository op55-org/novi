import type { ChildProcess, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { deserialize, serialize } from "node:v8";
import { Channel } from "../../src/host/channel.ts";

/**
 * Engine hosts within this process, for tests that ask much of an engine
 * and nothing of its process: starting one takes longer than most of what
 * they ask. The host's module, the channel's messages (written and read as
 * the pipe writes them) and how a host is started and ended are the
 * server's own; only the process is not. What a process of its own does
 * (its memory, its environment, its end) is tested in `host*.test.ts`, on
 * real ones, and each hosted engine by the conformance suite. A test file
 * takes these with:
 *
 *   vi.mock("node:child_process", async (original) =>
 *     (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
 *   );
 */
const forkWithin = ((_module: string | URL, [entry = ""]: readonly string[] = []) => {
  const child = new EventEmitter() as ChildProcess;
  let ended = false;
  /** What a message is at the other end of a pipe. */
  const sent = <T>(message: T): T => deserialize(serialize(message));
  const toServer = (message: unknown) => {
    const copy = sent(message);
    setImmediate(() => {
      if (!ended) child.emit("message", copy);
    });
  };
  const channel = new Channel<never>(toServer);
  const methods = import(entry).then((engine) => engine.default(channel));
  const end = (signal: NodeJS.Signals | null) => {
    if (ended) return;
    ended = true;
    setImmediate(() => child.emit("exit", null, signal));
  };
  methods.catch(() => end("SIGKILL"));
  return Object.assign(child, {
    pid: process.pid,
    send: (message: never, callback?: (error: Error | null) => void) => {
      const copy = sent(message);
      void methods.then((local) => {
        if (!ended) channel.receive(copy, local).catch(() => end("SIGKILL"));
      });
      setImmediate(() => callback?.(null));
      return true;
    },
    kill: (signal?: NodeJS.Signals) => {
      end(signal ?? "SIGTERM");
      return true;
    },
  });
}) as typeof fork;

/** Whether a host started now is one within this process: a test that ends a host's process sets it to false. */
export const hosts = { within: true };

/** `node:child_process`, whose `fork` starts a host within this process while `hosts.within` says so. */
export const withHostsWithin = (real: { fork: typeof fork }) => ({
  ...real,
  fork: ((...given: Parameters<typeof fork>) =>
    (hosts.within ? forkWithin : real.fork)(...given)) as typeof fork,
});
