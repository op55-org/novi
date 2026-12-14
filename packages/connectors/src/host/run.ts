import { BatchStream, CONFIRMED, RunControl, untilStopped } from "../run-control.ts";
import type { RunHandle, RunOptions, RunRequest } from "../types.ts";
import type { Channel } from "./channel.ts";
import { GRACE_MS } from "./process.ts";
import type { Statements } from "./protocol.ts";

/** A statement lease survives cancellation until the interrupt or the process exit is confirmed. */
export interface StatementLease {
  id: number;
  pipe: Channel<Statements>;
  stop(abort: boolean): Promise<void>;
  release(): void;
}

/** Runs a statement on a leased host. The server owns the signal and timer even during native calls. */
export async function runHosted(
  acquire: (control: RunControl) => Promise<StatementLease>,
  request: RunRequest,
  options: RunOptions,
): Promise<RunHandle> {
  const control = new RunControl(options);
  let lease: StatementLease | undefined;
  let stopping: Promise<void> | undefined;
  const release = async (ended: boolean) => {
    if (!lease) return;
    if (stopping) return stopping;
    const held = lease;
    if (!ended) {
      stopping = held.stop(false).finally(() => held.release());
      return stopping;
    }
    held.release();
  };
  try {
    lease = await acquire(control);
    control.throwIfStopped();
    const held = lease;
    const { id, pipe } = held;
    control.onStop(() => {
      stopping ??= held.stop(true).finally(() => held.release());
      options.lingering?.(stopping.then(() => CONFIRMED));
    });
    const answer = await untilStopped(
      pipe.call("run", id, request, {
        runId: options.runId,
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        maxRowBytes: options.maxRowBytes,
        maxRows: options.maxRows,
        maxReadBytes: options.maxReadBytes,
      }),
      control,
    );
    let ended = false;
    const batches = new BatchStream(
      {
        async read() {
          const next = await untilStopped(pipe.call("next", id), control);
          ended = next.done === true;
          return next.value;
        },
        release: () => release(ended),
        translate: (error) => error,
      },
      control,
      null,
    );
    return { ...answer, batches };
  } catch (error) {
    control.dispose();
    if (!stopping) await release(true);
    throw control.settle(error);
  }
}

/** An interrupt that does not settle within the grace ends the entire host. */
export async function stopStream(
  host: {
    pipe: Channel<Statements>;
    kill(): Promise<void>;
    within<T>(ms: number, work: Promise<T>): Promise<T>;
  },
  id: number,
  abort: boolean,
): Promise<void> {
  try {
    await host.within(GRACE_MS, host.pipe.call("stop", id, abort));
  } catch {
    await host.kill();
  }
}
