import { ByteMeter } from "../../batch-bytes.ts";
import { ResourcePool } from "../../pool.ts";
import { type BatchSource, BatchStream, RunControl, untilStopped } from "../../run-control.ts";
import type { DriverValue, RunColumn, RunHandle, RunOptions, StopOutcome } from "../../types.ts";
import { batchesOf, type PagedRows } from "./batches.ts";

/** One statement at a service that gives its rows in pages. */
export interface PagedStatement extends PagedRows {
  /** What the service calls it, once it has it. */
  readonly id: string | null;
  /** Whether the service said that it ended and its answers were read to their end: nothing is left to stop or close. */
  readonly ended: boolean;
  /** Bytes of a row read in part, counted in the run's room. */
  readonly held: number;
  /** Stops it, once; settles as the service says how it ended, and never rejects. */
  stop(): Promise<StopOutcome>;
}

/** A run's statement, opened once the run may send something. */
export interface OpenedRun {
  statement: PagedStatement;
  /** Sends the statement and waits for its columns, and how a row's text is read into their values. */
  start(): Promise<{ columns: RunColumn[]; valuesOf(row: string): DriverValue[] }>;
}

/** What one run holds: its statement, and the place it takes among the source's. */
interface Lease {
  statement: PagedStatement;
  lingering: RunOptions["lingering"];
  stopped: boolean;
  slot: symbol | null;
}

/**
 * The runs of a data source whose service gives rows in pages: at most
 * `size` at once. A run takes its place with its first room
 * (`RunControl.leased`) before it sends anything, so it never waits for a
 * place, or for a connection, while it holds memory.
 */
export class PagedRuns {
  readonly #leases = new Set<Lease>();
  readonly #slots: ResourcePool<symbol>;

  constructor(size: number) {
    this.#slots = new ResourcePool<symbol>(size, {
      create: async () => Symbol("statement"),
      destroy: () => undefined,
    });
  }

  /** Runs the statement `open` gives, as `Connection.run` asks; `translate` words its failures. */
  async run(
    options: RunOptions,
    open: (control: RunControl) => OpenedRun,
    translate: (error: unknown) => unknown,
  ): Promise<RunHandle> {
    const control = new RunControl(options);
    control.throwIfStopped();
    let slot: symbol;
    try {
      slot = await control.leased(
        () => this.#slots.acquire(control),
        (unused) => this.#slots.release(unused, true),
      );
    } catch (error) {
      control.dispose();
      throw control.settle(translate(error));
    }
    const { statement, start } = open(control);
    const lease: Lease = { statement, lingering: options.lingering, stopped: false, slot };
    this.#leases.add(lease);
    control.onStop(() => this.#stop(lease));
    const meter = new ByteMeter(options.maxBytes, options.maxRowBytes, control.room);
    try {
      const { columns, valuesOf } = await untilStopped(start(), control);
      const source: BatchSource = {
        read: batchesOf(statement, columns.length, valuesOf, { meter, control }),
        release: async () => this.#release(lease),
        translate,
      };
      return {
        columns,
        batches: new BatchStream(source, control, null),
        engineId: statement.id,
        // A row read in part; a whole one is handed over in the batch it was read for.
        readAhead: () => ({ rows: 0, bytes: statement.held }),
      };
    } catch (error) {
      control.dispose();
      this.#release(lease);
      throw control.settle(translate(error));
    }
  }

  /** Stops a run's statement, once, and accounts for its end. */
  #stop(lease: Lease): void {
    if (lease.stopped) return;
    lease.stopped = true;
    const stopped = lease.statement.stop();
    lease.lingering?.(stopped);
  }

  /** Gives back what a run holds: its statement ended, or stopped. */
  #release(lease: Lease): void {
    if (!lease.statement.ended) this.#stop(lease);
    this.#leases.delete(lease);
    const { slot } = lease;
    lease.slot = null;
    if (slot !== null) this.#slots.release(slot, true);
  }

  /** Stops every run in flight at once, and takes no more. */
  close(): void {
    for (const lease of this.#leases) this.#stop(lease);
    this.#leases.clear();
    this.#slots.close();
  }
}
