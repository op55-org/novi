/**
 * Room in the server's memory for one run's rows (`RunOptions.room`): what
 * the run holds for them, and what they take of it. It is the driver's
 * budget, read as it changes: nothing of a result is in memory beyond what
 * its run holds.
 *
 * - **What is taken counts at once.** A driver counts a row when it takes
 *   it in from the engine (`take`), rows it reads ahead of its reader
 *   included, and gives it back when it hands it over; the reader counts
 *   what it keeps. Beyond what is counted, a driver holds `READ_SLACK` at
 *   most of its own (a read it has not decided on, a header), what its
 *   client library buffers beneath it, the head of a message that is not a
 *   row (`MESSAGE_BYTES`), and one row its engine's library hands over
 *   whole before it can be measured, until it is measured.
 * - **A row that does not fit waits at the engine, or is dropped.** Where a
 *   driver sees a row's size before it takes the row in, and can leave the
 *   row at the engine meanwhile (by not reading its connection on), it asks
 *   for the row's room and waits (`ask`). A row already in hand is never
 *   kept through a wait: `take` gives it room at once, or says no, and the
 *   driver drops it, keeping only its size.
 * - **A connection and the first room are had together, or neither.** A
 *   driver takes its run's first room once it holds what its statement
 *   runs on (a connection, a thread) and before it sends the engine
 *   anything (`first`, which never waits). Where the room is not there
 *   it gives the connection back and waits for the run's turn holding
 *   nothing (`turn`), then takes a connection again. So a run that waits
 *   for memory holds no connection, which work needing no memory can use,
 *   and a run that waits for a connection holds no memory, which only a
 *   statement holding a connection gives back. `RunControl.leased` does
 *   all of it.
 * - **A run that cannot have room gives back and runs again.** `ask`
 *   rejects, and `take` says no, when the run cannot have the room; the
 *   run's owner then gives back everything the run holds and runs it again
 *   with its whole limit held, where it cannot want for room.
 */
export interface RunRoom {
  /** Bytes the run holds for its rows now; it grows as the run asks. */
  readonly held: number;
  /**
   * Bytes its rows take of it now: those its driver took in and has not
   * handed over, and those its reader keeps.
   */
  readonly taken: number;
  /**
   * Takes what the run holds before its first row, if it can have it now;
   * false where it cannot, and then nothing is held. A driver calls it
   * once it holds what its statement runs on (a connection, a thread) and
   * before it sends the engine anything; on false it gives that back and
   * waits for the run's turn (`turn`). With `"dispatch"` the driver
   * reports the start itself, after its last admission check.
   */
  first(start?: "dispatch"): boolean;
  /** Free an offer or unused first grant before another wait. Keep the run's arrival. */
  defer?(): void;
  /**
   * Waits until the run may have its first room, holding nothing; the
   * driver holds nothing of the engine's meanwhile, and takes the room
   * with `first` once it has a connection again. Rejects when the run
   * cannot have it: the driver rethrows.
   */
  turn(): Promise<void>;
  /**
   * Waits until the run holds room for `bytes` more than its rows take, up
   * to its result's limit: room for rows not taken in yet, which wait at
   * the engine meanwhile. Once it resolves, the driver takes in what it
   * asked for without measuring it against the room again: past the
   * result's limit the room does not grow, and what is taken is counted
   * all the same. Rejects when the run cannot have it: the driver stops
   * its statement, gives back what it holds, and rethrows.
   */
  ask(bytes: number): Promise<void>;
  /**
   * Counts `bytes` taken in, in hand; a negative count gives them back.
   * What passes what the run holds is given room at once where the run can
   * have it; false where it cannot, and then nothing is counted: the caller
   * drops what it took in, and the run is told.
   */
  take(bytes: number): boolean;
}

/**
 * A room that never runs out: for runs no server memory is held for (a
 * download, a test, a catalog's read), where `RunOptions.maxBytes` alone
 * bounds a driver. It still counts what is taken, so a driver's account
 * reads the same.
 */
export function unboundedRoom(): RunRoom {
  let taken = 0;
  return {
    held: Number.POSITIVE_INFINITY,
    get taken() {
      return taken;
    },
    first: () => true,
    turn: () => Promise.resolve(),
    ask: () => Promise.resolve(),
    take: (bytes) => {
      taken += bytes;
      return true;
    },
  };
}
