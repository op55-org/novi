import { droppedRow, rowBytes } from "../batch-bytes.ts";
import { BatchStream, CONFIRMED, RunControl, untilStopped } from "../run-control.ts";
import type { DriverValue, RunHandle, RunOptions, RunRequest, StatementPlace } from "../types.ts";
import type { Channel } from "./channel.ts";
import { GRACE_MS } from "./process.ts";
import type { Statements } from "./protocol.ts";

/** A statement lease survives cancellation until the interrupt or the process exit is confirmed. */
export interface StatementLease {
  id: number;
  place?: StatementPlace;
  pipe: Channel<Statements>;
  begin?(): boolean;
  stop(abort: boolean): Promise<void>;
  release(): void;
}

/**
 * Runs a statement on a leased host. The server owns the signal and timer
 * even during native calls, and the run's room: the lease is had with the
 * run's first room or not at all, the host is told with each batch asked
 * for what room is left, and a row is counted as it arrives. The host's
 * rows are outside the server's memory until then: one the room has no
 * place for stays there while the run asks for its room.
 */
export async function runHosted(
  acquire: (control: RunControl) => Promise<StatementLease>,
  request: RunRequest,
  options: RunOptions,
  control = new RunControl(options),
): Promise<RunHandle> {
  let lease: StatementLease | undefined;
  let stopping: Promise<void> | undefined;
  try {
    // Nothing is sent to a host before its run has its first room.
    for (;;) {
      lease = await control.leased(
        () => acquire(control),
        (unused) => {
          unused.release();
          // RunControl rechecks a stale grant in its original position.
          if (unused.place?.current?.() !== false) unused.place?.giveBack();
        },
        options.place?.started ? "dispatch" : undefined,
      );
      control.throwIfStopped();
      if (lease.begin?.() !== false) break;
      control.room.defer?.();
      lease.release();
      lease = undefined;
    }
    const held = lease;
    const { id, pipe } = held;
    const pending = untilStopped(
      pipe.call("run", id, request, {
        runId: options.runId,
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        maxRowBytes: options.maxRowBytes,
        maxRows: options.maxRows,
        maxReadBytes: options.maxReadBytes,
        file: options.file,
      }),
      control,
    );
    // A cut batch can close its cursor before its reader sees it. Register
    // the stop synchronously, even if the reader never awaits return().
    const stop = (abort: boolean) => {
      if (stopping) return stopping;
      stopping = held.stop(abort).finally(() => held.release());
      options.lingering?.(stopping.then(() => CONFIRMED));
      return stopping;
    };
    control.onStop(() => stop(true));
    // A progress listener can stop the run synchronously. Its interrupt
    // must follow the request on the pipe.
    options.place?.started?.();
    const answer = await pending;
    let ended = false;
    const { room } = control;
    const batches = new BatchStream(
      {
        async read() {
          let granted = false;
          for (;;) {
            const left = Math.max(0, room.held - room.taken);
            const next = await untilStopped(pipe.call("next", id, left, granted), control);
            if ("end" in next) {
              ended = true;
              return next.end;
            }
            if ("wants" in next) {
              await untilStopped(room.ask(next.wants), control);
              granted = true;
              continue;
            }
            // The host ends its rows at the room it was told. A room is
            // granted only as far as its result's limit: a row it cannot
            // take at once is dropped, and the rows end there.
            const { rows } = next;
            // Counted once, by the host: row by row only where the room cannot take them all.
            if (room.take(next.bytes)) return control.counted(rows, next.bytes);
            let taken = 0;
            for (let r = 0; r < rows.length; r++) {
              const row = rows[r] as DriverValue[];
              const bytes = rowBytes(row);
              if (!room.take(bytes)) {
                droppedRow(row, bytes);
                return control.counted(rows.slice(0, r + 1), taken);
              }
              taken += bytes;
            }
            return control.counted(rows, taken);
          }
        },
        async release() {
          if (stopping) return stopping;
          if (!ended) return stop(false);
          held.release();
        },
        translate: (error) => error,
      },
      control,
      null,
    );
    // Rows arrive only when asked for, and are counted as they do.
    return { ...answer, batches, readAhead: () => ({ rows: 0, bytes: 0 }) };
  } catch (error) {
    control.dispose();
    // A binding failure can lead to a column check on another lease.
    // No cursor reached the reader, so it needs none of this grant.
    control.room.defer?.();
    if (!stopping) lease?.release();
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
