import { fork } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { Channel, type Methods, restarted } from "./channel.ts";

const events = channel("novi.engine.host");
const requests = channel("novi.engine.request");
const HEAP_MB = 512;
/** Long enough to interrupt a statement, within the server's stop grace. */
export const GRACE_MS = 2000;
/** Idle lifetime of an open pool member in milliseconds. */
export const IDLE_MS = 30_000;

/** One private child process. A kill is confirmed only by exit, never by sending the signal. */
export class EngineHost<Remote extends Methods<Remote>> {
  readonly pipe: Channel<Remote>;
  readonly exited: Promise<void>;
  readonly #kill: () => void;
  #ending = false;
  #next = 0;
  #listeners = new Set<() => void>();

  constructor(entry: URL, nativeMb: number, local: object) {
    // No inherited inspector, loader, environment, or output (even an
    // abort's diagnostics could quote a statement or a value).
    const bytes = (HEAP_MB + 512 + nativeMb) * 1024 * 1024;
    const child = fork(
      new URL("./child.ts", import.meta.url),
      [entry.href, String(process.pid), String(bytes)],
      {
        env: {},
        execArgv: [`--max-old-space-size=${HEAP_MB}`],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    this.#kill = () => child.kill("SIGKILL");
    const fail = () => void this.kill();
    this.pipe = new Channel((message) => {
      try {
        if (requests.hasSubscribers && "method" in message) {
          // Operational diagnostics never include request arguments or replies.
          requests.publish({ pid: child.pid, method: message.method, entry: entry.href });
        }
        child.send(message, (error) => {
          if (error) fail();
        });
      } catch {
        fail();
      }
    });
    child.on("message", (message: Parameters<typeof this.pipe.receive>[0]) => {
      this.pipe.receive(message, local).catch(fail);
    });
    child.on("disconnect", fail);
    this.exited = new Promise<void>((resolve) => {
      const end = () => {
        this.#ending = true;
        this.pipe.end();
        for (const listener of this.#listeners) listener();
        resolve();
      };
      child.once("exit", end);
      child.on("error", () => {
        // A failed spawn has no process and need not emit exit.
        if (child.pid === undefined) end();
        else fail();
      });
    });
    if (events.hasSubscribers) events.publish({ pid: child.pid, entry: entry.href });
  }

  /** Release even a cursor whose consumer is between reads. */
  onExit(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Unique among all streams of this process, independent of the caller's run id. */
  stream(): number {
    return ++this.#next;
  }

  /** Whether another operation can start here. */
  get available(): boolean {
    return !this.#ending;
  }

  /** End every operation here and wait until the OS has reclaimed the process. */
  kill(): Promise<void> {
    if (!this.#ending) {
      this.#ending = true;
      this.#kill();
    }
    return this.exited;
  }

  /** Give a request with no run timer a deadline, even if the host stops responding. */
  async within<T>(ms: number, work: Promise<T>): Promise<T> {
    const timer = setTimeout(() => void this.kill(), ms);
    try {
      return await work;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A registration's restart delay. Never respawn in the absence of a caller. */
export class HostLauncher<Remote extends Methods<Remote>> {
  readonly #entry: URL;
  #failures = 0;
  #retryAt = 0;

  constructor(entry: URL) {
    this.#entry = entry;
  }

  /** Starts through the first reply, with backoff only for failure to start. */
  async start(
    nativeMb: number,
    local: object,
    open: (host: EngineHost<Remote>) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<EngineHost<Remote>> {
    if (Date.now() < this.#retryAt) throw restarted();
    let host: EngineHost<Remote> | undefined;
    const abort = () => void host?.kill();
    try {
      host = new EngineHost<Remote>(this.#entry, nativeMb, local);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      await host.within(30_000, open(host));
      this.#failures = 0;
      return host;
    } catch (error) {
      if (!host?.available && !signal?.aborted) {
        this.#retryAt = Date.now() + Math.min(5000, 250 * 2 ** this.#failures++);
      }
      await host?.kill();
      if (!host) throw restarted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}
