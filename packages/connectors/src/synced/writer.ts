import { NoviError } from "@novi/core";
import { EngineRestarted } from "../errors.ts";
import { type EngineHost, GRACE_MS, HostLauncher } from "../host/process.ts";
import type { EngineWork } from "../types.ts";
import type { SampleOptions } from "./delimited.ts";
import {
  type CopyDeclaration,
  checkPlace,
  type TableStart,
  WIDEST_WRITER_MB,
  type WorkingCopyOptions,
} from "./store.ts";
import type { PullBatch, PullEnd, Replaces, SyncedTable } from "./types.ts";
import type writer from "./writer-host.ts";

type Writer = ReturnType<typeof writer>;
type Progress = Awaited<ReturnType<Writer["open"]>>;
const launcher = new HostLauncher<Writer>(new URL("./writer-host.ts", import.meta.url));
/** How long one step of a working copy may take. */
const STEP_MS = 300_000;

/** A lost writer's own words are about a question. Here a sync or an upload was under way. */
function lost(error: unknown): never {
  if (!(error instanceof EngineRestarted)) throw error;
  throw new EngineRestarted(
    "The data could not be written: the process writing it ended, as it does when the server runs out of memory. Try again. If it keeps happening, bring in less at once or ask an administrator to give the server more memory.",
  );
}

/**
 * A pass owns one writer. A process failure ends the pass. Only a later
 * pass may resume from what a transaction committed, never a replay of a
 * message whose answer was lost.
 */
export class WorkingCopy {
  readonly file: string;
  readonly #host: EngineHost<Writer>;
  #progress: Progress;
  #closing?: Promise<void>;

  private constructor(file: string, host: EngineHost<Writer>, progress: Progress) {
    this.file = file;
    this.#host = host;
    this.#progress = progress;
  }

  /**
   * Open or resume a working file, giving the writer only the copy's settings.
   * `report` hears how many rows the writer has read of the files it was given.
   */
  static async open(
    options: WorkingCopyOptions,
    work: EngineWork = { of: options.file },
    report?: (rows: number) => void,
  ): Promise<WorkingCopy> {
    let progress: Progress = { rows: 0, tablesDone: 0 };
    const host = await launcher
      .start(
        Math.max(WIDEST_WRITER_MB, options.memoryLimitMb ?? 0),
        { progress: (rows: number) => report?.(rows) },
        async (child) => {
          progress = await child.pipe.call("open", options);
        },
        // Where the file system makes no clone, a new working copy is a copy of the whole file.
        { ...work, withinMs: STEP_MS },
      )
      .catch(lost);
    return new WorkingCopy(options.file, host, progress);
  }

  get rows(): number {
    return this.#progress.rows;
  }
  get tablesDone(): number {
    return this.#progress.tablesDone;
  }

  async #step<T extends Progress>(answer: Promise<T>): Promise<T> {
    const reply = await this.#host.within(STEP_MS, answer).catch(lost);
    this.#progress = reply;
    return reply;
  }

  async declare(tables: readonly SyncedTable[]): Promise<void> {
    await this.#step(this.#host.pipe.call("declare", tables));
  }
  async start(table: SyncedTable): Promise<TableStart> {
    return (await this.#step(this.#host.pipe.call("start", table))).start;
  }
  async begin(table: string, replaces: Replaces): Promise<void> {
    await this.#step(this.#host.pipe.call("begin", table, replaces));
  }
  async write(table: string, batch: PullBatch): Promise<number> {
    // A service's place can nest too deeply even for the channel's serializer.
    checkPlace(table, batch.resume, "resume");
    return (await this.#step(this.#host.pipe.call("write", table, batch))).written;
  }
  async end(table: string, end: PullEnd): Promise<void> {
    checkPlace(table, end.mark, "mark");
    await this.#step(this.#host.pipe.call("end", table, end));
  }

  marks() {
    return this.#host.within(30_000, this.#host.pipe.call("marks")).catch(lost);
  }

  /** The checkpoint and file close must succeed before the file can be published. */
  async finish(name?: string): Promise<CopyDeclaration> {
    try {
      return await this.#host.within(STEP_MS, this.#host.pipe.call("finish", name)).catch(lost);
    } finally {
      await this.close();
    }
  }

  /** Wait for file ownership to end before the next pass can use the same path. */
  close(): Promise<void> {
    this.#closing ??= this.#host
      .within(GRACE_MS, this.#host.pipe.call("close"))
      .catch(() => undefined)
      .then(() => this.#host.kill());
    return this.#closing;
  }
}

/** Preview in a disposable writer with no working copy and only one file. */
export async function previewFile(
  options: SampleOptions,
  signal: AbortSignal,
  timeoutMs: number,
  work: EngineWork = { of: options.file },
) {
  const host = await launcher.start(WIDEST_WRITER_MB, {}, async () => {}, { ...work, signal });
  const stop = () => void host.kill();
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) stop();
    return await host.within(timeoutMs, host.pipe.call("sampleFile", options));
  } catch (error) {
    // A lost engine's own words are about a question. Here a person waits on a file.
    if (!host.available && !signal.aborted)
      throw new NoviError(
        "unavailable",
        "The file could not be read this time. Try again. If it keeps happening, upload a smaller file or ask an administrator to check the server’s memory.",
      );
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    await host.kill();
  }
}
