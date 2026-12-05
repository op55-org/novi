import { Worker } from "node:worker_threads";
import {
  sqliteWorkerSource,
  type WorkerFailure,
  type WorkerReply,
  type WorkerRequest,
} from "./worker.ts";

/** The error a request ends with when its thread was stopped. */
export class WorkerStopped extends Error {
  constructor() {
    super("The SQLite worker thread was stopped.");
    this.name = "WorkerStopped";
  }
}

/** A failure reported by the thread: SQLite's message and result code. */
export class SqliteFailure extends Error {
  readonly errcode: number | null;

  constructor(failure: WorkerFailure) {
    super(failure.message);
    this.name = "SqliteFailure";
    this.errcode = failure.errcode;
  }
}

/** One thread with the database open in it. Requests go one at a time. */
export class SqliteWorker {
  readonly #worker: Worker;
  #pending: { resolve: (reply: WorkerReply) => void; reject: (error: unknown) => void } | null =
    null;
  #stopped = false;
  version = "";
  /** Settles once the thread has exited, which a stopped thread does only after the step it is in. */
  readonly exited: Promise<void>;

  constructor() {
    this.#worker = new Worker(sqliteWorkerSource, { eval: true });
    this.#worker.unref();
    this.exited = new Promise((resolve) => this.#worker.once("exit", () => resolve()));
    this.#worker.on("message", (reply: WorkerReply) => {
      const pending = this.#pending;
      this.#pending = null;
      pending?.resolve(reply);
    });
    const fail = () => this.#fail();
    this.#worker.on("error", fail);
    this.#worker.on("exit", fail);
  }

  /** Whether the thread has been stopped or has died. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Sends a request and waits for its reply; a failure reply rejects with a `SqliteFailure`. */
  async request(request: WorkerRequest): Promise<WorkerReply & { ok: true }> {
    if (this.#stopped) throw new WorkerStopped();
    if (this.#pending !== null) throw new Error("The SQLite worker is already busy.");
    const reply = await new Promise<WorkerReply>((resolve, reject) => {
      this.#pending = { resolve, reject };
      this.#worker.postMessage(request);
    });
    if (!reply.ok) throw new SqliteFailure(reply);
    return reply;
  }

  /**
   * Stops the thread. A request in flight fails at once. SQLite cannot be
   * interrupted from outside, so a step already running inside SQLite
   * finishes before the thread exits: the promise returned (`exited`)
   * settles then, and until it does the thread still counts.
   */
  stop(): Promise<void> {
    if (!this.#stopped) {
      this.#fail();
      void this.#worker.terminate().catch(() => undefined);
    }
    return this.exited;
  }

  #fail(): void {
    this.#stopped = true;
    const pending = this.#pending;
    this.#pending = null;
    pending?.reject(new WorkerStopped());
  }
}
