import { fork } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { EngineRestarted } from "../errors.ts";
import type { EngineEnd, EngineWork } from "../types.ts";
import { Channel, type Methods, restarted } from "./channel.ts";
import { type IdleHosts, idleHosts } from "./idle.ts";
import { endedForMemory, memoryLimit } from "./memory.ts";

const events = channel("novi.engine.host");
const requests = channel("novi.engine.request");
const HEAP_MB = 512;
/** The most memory a process may hold before it ends itself, in bytes, with the engine's own allowance. */
const mostBytes = (nativeMb: number) => (HEAP_MB + 512 + nativeMb) * 1024 * 1024;
/**
 * The part of that a process is started with room for. Few come near the
 * most they may take: at work on 100,000 rows, a process of each kind
 * held less than a twelfth of it.
 */
const ROOM_SHARE = 1 / 8;
/** Below this many bytes for the server and all it starts, each process keeps to less memory. */
const SMALL_MACHINE = 2 * 1024 ** 3;
/**
 * What V8 is started with. A small young generation takes 25 to 35 MB off
 * a process at work on 100,000 rows, for about a twentieth more of its
 * time: worth it only where memory is what runs out.
 */
const heapFlags = () => [
  `--max-old-space-size=${HEAP_MB}`,
  ...(memoryLimit() < SMALL_MACHINE ? ["--max-semi-space-size=2"] : []),
];
/** What everyone with a statement in a process hears where the system ended it for want of memory. */
export const OUT_OF_MEMORY =
  "The server ran out of memory while this ran. Narrow the question, with a filter or fewer rows: run again as it is, it may run out again. Whoever runs Novi can give the server more memory.";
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
  /** Why the process was sent its kill: unset while nothing here has ended it. */
  #cause?: "asked" | EngineEnd["cause"];
  #next = 0;
  #listeners = new Set<() => void>();

  /** `ended` is told of an end nobody here asked for: see `EngineEnd`. */
  constructor(entry: URL, nativeMb: number, local: object, ended?: (end: EngineEnd) => void) {
    const before = endedForMemory();
    // No inherited inspector, loader, environment, or output (even an
    // abort's diagnostics could quote a statement or a value).
    const child = fork(
      new URL("./child.ts", import.meta.url),
      [entry.href, String(process.pid), String(mostBytes(nativeMb))],
      {
        env: {},
        execArgv: heapFlags(),
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    this.#kill = () => child.kill("SIGKILL");
    const fail = () => void this.#end("ended");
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
      const end = (code: number | null, signal: NodeJS.Signals | null) => {
        this.#ending = true;
        let cause = this.#cause ?? "ended";
        // The pipe can break before the exit is known, so "ended" may be set already.
        if (cause === "ended" && signal === "SIGKILL" && endedForMemory() > before)
          cause = "memory";
        const waiting = this.pipe.end(
          cause === "memory" ? new EngineRestarted(OUT_OF_MEMORY) : undefined,
        );
        if (cause !== "asked") ended?.({ cause, code, signal, waiting });
        // Tell the owner while the leases still name this process, before
        // releasing any turn that could admit work to its replacement.
        for (const listener of this.#listeners) listener();
        resolve();
      };
      child.once("exit", end);
      child.on("error", () => {
        // A failed spawn has no process and need not emit exit.
        if (child.pid === undefined) end(null, null);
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
    return this.#end("asked");
  }

  /** The first cause to end the process is the one its end is told with. */
  #end(cause: "asked" | EngineEnd["cause"]): Promise<void> {
    if (!this.#ending) {
      this.#ending = true;
      this.#cause = cause;
      this.#kill();
    }
    return this.exited;
  }

  /** Give a request with no run timer a deadline, even if the host stops responding. */
  async within<T>(ms: number, work: Promise<T>): Promise<T> {
    const timer = setTimeout(() => void this.#end("unresponsive"), ms);
    try {
      return await work;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What a start may be given beside what it starts. */
export interface StartOptions extends EngineWork {
  /** How long the first reply may take, in milliseconds; 30 seconds when absent. */
  withinMs?: number;
  /** Ends the start, and the host with it. */
  signal?: AbortSignal;
}

/** Delays kept this long after they ran out, in milliseconds, so a count of failures outlives a pause. */
const DELAY_KEPT_MS = 60_000;

/** A registration's restart delays. Never respawn in the absence of a caller. */
export class HostLauncher<Remote extends Methods<Remote>> {
  readonly #entry: URL;
  readonly #idle: IdleHosts;
  /** Failures to start in a row, and when the next start may be tried, by what was started. */
  readonly #delays = new Map<string, { failures: number; retryAt: number }>();

  constructor(entry: URL, idle: IdleHosts = idleHosts) {
    this.#entry = entry;
    this.#idle = idle;
  }

  /**
   * Starts through the first reply, with backoff only for failure to start.
   * Idle processes end first where the machine has too little memory left.
   */
  async start(
    nativeMb: number,
    local: object,
    open: (host: EngineHost<Remote>) => Promise<unknown>,
    { signal, of, ended, withinMs = 30_000 }: StartOptions,
  ): Promise<EngineHost<Remote>> {
    if (Date.now() < (this.#delays.get(of)?.retryAt ?? 0)) throw restarted();
    let host: EngineHost<Remote> | undefined;
    const abort = () => void host?.kill();
    const started = this.#idle.starting(mostBytes(nativeMb) * ROOM_SHARE, signal);
    try {
      if (this.#idle.short) {
        await this.#idle.makeRoom(signal);
        signal?.throwIfAborted();
      }
      host = new EngineHost<Remote>(this.#entry, nativeMb, local, ended);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      await host.within(withinMs, open(host));
      this.#delays.delete(of);
      return host;
    } catch (error) {
      if (!host?.available && !signal?.aborted) {
        const now = Date.now();
        for (const [key, delay] of this.#delays) {
          if (delay.retryAt + DELAY_KEPT_MS < now) this.#delays.delete(key);
        }
        const failures = this.#delays.get(of)?.failures ?? 0;
        this.#delays.set(of, {
          failures: failures + 1,
          retryAt: now + Math.min(5000, 250 * 2 ** failures),
        });
      }
      await host?.kill();
      if (!host) throw restarted();
      throw error;
    } finally {
      started();
      signal?.removeEventListener("abort", abort);
    }
  }
}
