import { describe, expect, it, vi } from "vitest";
import {
  BATCH_BYTES,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  type DriverValue,
  RunControl,
  type RunEnd,
  TOO_LONG,
  waitedOut,
} from "../src/index.ts";
import { cursorReader, type RowCursor } from "./example/batches.ts";
import { RecordingRoom } from "./support/room.ts";

/**
 * The guide's reader of a cursor (`example/batches.ts`), through a
 * `BatchStream` as a driver gives it: rows end complete only when the
 * cursor says so, a batch ends at about `BATCH_BYTES`, and a row longer
 * than the run may still read ends the rows cut by bytes.
 */

/** A cursor over `rows`, refusing a row whose text is longer than the limit it is given. */
function cursorOver(rows: DriverValue[][]): RowCursor & { limits: number[] } {
  let at = 0;
  const limits: number[] = [];
  return {
    limits,
    async next(limit) {
      limits.push(limit);
      const row = rows[at++];
      if (row === undefined) return null;
      return JSON.stringify(row).length > limit ? TOO_LONG : row;
    },
  };
}

/** Every batch of a stream, and how it ended. */
async function drain(
  cursor: RowCursor,
  maxBytes?: number,
): Promise<{ batches: DriverValue[][][]; end: RunEnd }> {
  const control = new RunControl({
    runId: "0193a000-0000-7000-8000-000000000001",
    signal: new AbortController().signal,
    timeoutMs: 10_000,
  });
  const read = cursorReader(cursor, { maxBytes });
  const stream = new BatchStream(
    { read, release: async () => undefined, translate: (error) => error },
    control,
    null,
  );
  const batches: DriverValue[][][] = [];
  for (;;) {
    const next = await stream.next();
    if (next.done === true) return { batches, end: next.value };
    batches.push(next.value);
  }
}

describe("a batch a run built before it had a reader", () => {
  it.each([
    ["ended by its reader", (stream: BatchStream) => stream.return()],
    ["stopped", (_: BatchStream, controller: AbortController) => controller.abort()],
  ])("leaves the run's room with a run %s before it is taken", async (_, end) => {
    const room = new RecordingRoom(BATCH_BYTES);
    const controller = new AbortController();
    const control = new RunControl({
      runId: "0193a000-0000-7000-8000-000000000001",
      signal: controller.signal,
      timeoutMs: 10_000,
      room,
    });
    room.first();
    room.take(700);
    // Counted as the driver counted it, which measuring it again would not give.
    const first = control.counted([["a row"]], 700);
    const source = {
      read: async () => COMPLETE,
      release: async () => undefined,
      translate: (error: unknown) => error,
    };
    await end(new BatchStream(source, control, first), controller);
    expect(room.taken).toBe(0);
  });
});

it("waits out a statement that has no time limit, rather than not at all", async () => {
  vi.useFakeTimers();
  try {
    let over = false;
    void waitedOut(Number.POSITIVE_INFINITY, CONFIRMED).then(() => {
      over = true;
    });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(over).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

describe("the guide's reader of a cursor", () => {
  it("ends the rows complete only when the cursor says there are no more", async () => {
    const { batches, end } = await drain(
      cursorOver([
        [1, "a"],
        [2, "b"],
      ]),
    );
    expect(batches.flat()).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(end).toEqual({ complete: true });
  });

  it("ends a batch at about BATCH_BYTES", async () => {
    const wide = "x".repeat(64 * 1024);
    const rows = Array.from({ length: 200 }, (_, n): DriverValue[] => [n, wide]);
    const { batches, end } = await drain(cursorOver(rows));
    expect(batches.flat()).toHaveLength(200);
    expect(batches.length).toBeGreaterThan(1);
    expect((batches[0]?.length ?? 0) * wide.length).toBeLessThanOrEqual(BATCH_BYTES + wide.length);
    expect(end).toEqual({ complete: true });
  });

  it("ends the rows cut by bytes at a row longer than the run may still read", async () => {
    const cursor = cursorOver([
      [1, "a"],
      [2, "y".repeat(200_000)],
      [3, "c"],
    ]);
    const { batches, end } = await drain(cursor, 1024);
    expect(batches.flat()).toEqual([[1, "a"]]);
    expect(end).toEqual({ complete: false, cut: "bytes" });
    expect(Math.max(...cursor.limits)).toBeLessThan(200_000);
  });
});
