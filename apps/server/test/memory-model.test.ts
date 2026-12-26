import { ResourcePool, RunControl, type RunRoom } from "@novi/connectors";
import { describe, expect, it } from "vitest";
import {
  type MemoryHold,
  type MemoryPerson,
  type MemoryPlace,
  MemoryRefusal,
  ResultMemory,
} from "../src/pipeline/memory.ts";
import { type Attempt, type ServerRoom, WaitBudget, withRoom } from "../src/pipeline/room.ts";
import { mulberry32 } from "./support/random.ts";

/**
 * A model of the server's result memory as runs use it, with the real
 * pieces: `ResultMemory`, `ServerRoom` and `withRoom`, `RunControl.leased`
 * over a source's pool of connections. Runs of five people take a
 * connection with their first room, read rows of every size (some left at
 * the engine until they have room, some in hand), hand them to a reader
 * that keeps them, hold their result while it is written, and give it
 * back; some are cancelled, wherever they are.
 *
 * Nothing here ends by a clock: every wait would outlast the test, and a
 * seeded scheduler decides which run moves next, one step at a time. So a
 * trial is the same on any machine, and what is held is held in counts.
 * After every step:
 *
 * - what is held never passes the limit, and is exactly its people's rooms';
 * - a room's rows are within its hold, or past its result's limit;
 * - a run that waits for memory holds no connection, and a run that waits
 *   for a connection holds no memory;
 * - no result was given room ahead of its rows while a run waited to start.
 *
 * And of a whole trial: some run can always move (no standstill between
 * memory and connections); a run sends its statement at most twice; every
 * run that was not cancelled is answered, since nothing it waits for is
 * kept from it for ever; and nothing is held or waiting at the end.
 */

const GRANT = 9;
const BATCH = 8;
const CAP = 128;
const PEOPLE: MemoryPerson[] = ["ada", "bo", "cy", "dee", null];
/** Longer than any trial: no wait ends by its own time. */
const NEVER_MS = 3_600_000;
/** Steps past which a trial is taken to go round for ever. */
const MOST_STEPS = 200_000;

/** A memory that notes each grant of room ahead of need made while a run waited to start. */
class WatchedMemory extends ResultMemory {
  aheadWhileStarting = 0;

  override place(person: MemoryPerson, bytes: number, arrival?: number): MemoryPlace {
    const place = super.place(person, bytes, arrival);
    return {
      take: () => {
        const hold = place.take();
        return hold === null ? null : this.#watched(hold);
      },
      turn: (signal, waitUntil) => place.turn(signal, waitUntil),
      leave: () => place.leave(),
    };
  }

  #watched(hold: MemoryHold): MemoryHold {
    const noted = (bytes: number, spare?: boolean) => {
      const starting = this.starting;
      const before = hold.bytes;
      const grown = hold.growNow(bytes, spare);
      if (grown && spare === true && hold.bytes > before && starting > 0) this.aheadWhileStarting++;
      return grown;
    };
    return {
      get bytes() {
        return hold.bytes;
      },
      grow: (bytes, signal, waitUntil) => hold.grow(bytes, signal, waitUntil),
      growNow: noted,
      shrink: (bytes) => hold.shrink(bytes),
      release: () => hold.release(),
    };
  }
}

/** One run of the model, and where it is. */
interface Run {
  index: number;
  person: MemoryPerson;
  /** What it waits for before its statement is sent; null once it reads, or holds its result. */
  waitsFor: "connection" | "memory" | null;
  connection: symbol | null;
  /** The room of the attempt in hand, or its result's. */
  room: ServerRoom | null;
  attempts: number;
  /** Statements it sent its engine. */
  statements: number;
  abort: AbortController;
  /** The step at which it is cancelled; null where it is not. */
  cancelAt: number | null;
  cancelled: boolean;
  outcome: string | null;
}

interface Trial {
  seed: number;
  limit: number;
  connections: number;
  runs: number;
}

interface Seen {
  steps: number;
  checks: number;
  mostHeld: number;
  /** Waits for memory begun. */
  waitedForMemory: number;
  /** Runs found waiting for a connection, counted at every step they waited. */
  waitingForConnection: number;
  gaveBack: number;
  secondAttempts: number;
  cancelled: number;
  answered: number;
  dropped: number;
  failures: string[];
}

const nothingSeen = (): Seen => ({
  steps: 0,
  checks: 0,
  mostHeld: 0,
  waitedForMemory: 0,
  waitingForConnection: 0,
  gaveBack: 0,
  secondAttempts: 0,
  cancelled: 0,
  answered: 0,
  dropped: 0,
  failures: [],
});

async function trial(setup: Trial, seen: Seen): Promise<void> {
  const random = mulberry32(setup.seed);
  const upTo = (most: number) => Math.floor(random() * (most + 1));
  const memory = new WatchedMemory(setup.limit, NEVER_MS, GRANT);
  const pool = new ResourcePool<symbol>(setup.connections, {
    create: async () => Symbol("connection"),
    destroy: () => undefined,
  });
  /** The rooms not yet given back, each with its person. */
  const rooms = new Map<ServerRoom, MemoryPerson>();
  /** Runs at a step of their own, each with what lets it take the step. */
  const ready: (() => void)[] = [];
  const step = () => new Promise<void>((resolve) => ready.push(resolve));
  const fail = (where: string, what: string) => {
    if (seen.failures.length < 20) {
      seen.failures.push(`seed ${setup.seed}, step ${seen.steps}, ${where}: ${what}`);
    }
  };

  const one = async (run: Run): Promise<void> => {
    await step();
    // Bytes the statement gives: often next to nothing, sometimes more than a result may hold.
    const size = random() < 0.4 ? upTo(2) : upTo(180);
    try {
      const { room } = await withRoom(
        {
          memory,
          person: run.person,
          cap: CAP,
          signal: run.abort.signal,
          budget: new WaitBudget(NEVER_MS),
          deadline: () => Date.now() + NEVER_MS,
          pause: () => () => undefined,
          learned: { reserved: false },
          ahead: BATCH,
        },
        async (room): Promise<Attempt<number>> => {
          run.attempts++;
          // The attempt before gave its room back as it ended.
          if (run.room !== null) rooms.delete(run.room);
          run.room = room;
          rooms.set(room, run.person);
          const watched: RunRoom = {
            get held() {
              return room.held;
            },
            get taken() {
              return room.taken;
            },
            first: () => room.first(),
            turn: async () => {
              run.waitsFor = "memory";
              seen.waitedForMemory++;
              try {
                await room.turn();
              } finally {
                run.waitsFor = null;
              }
            },
            ask: (bytes) => room.ask(bytes),
            take: (bytes) => room.take(bytes),
          };
          const control = new RunControl({
            runId: `run-${run.index}`,
            signal: run.abort.signal,
            timeoutMs: NEVER_MS,
            room: watched,
          });
          try {
            const connection = await control.leased(
              async () => {
                run.waitsFor = "connection";
                try {
                  const taken = await pool.acquire(control);
                  run.connection = taken;
                  return taken;
                } finally {
                  run.waitsFor = null;
                }
              },
              (unused) => {
                seen.gaveBack++;
                run.connection = null;
                pool.release(unused, true);
              },
            );
            try {
              run.statements++;
              let kept = 0;
              let cut = false;
              while (kept < size) {
                await step();
                control.throwIfStopped();
                // Room for a batch before a read, with nothing in hand.
                await control.room.ask(BATCH);
                const row = random() < 0.1 ? 1 + upTo(29) : 1 + upTo(3);
                if (random() < 0.3) {
                  // A row its library hands over whole: room at once, or dropped.
                  if (!control.room.take(row)) {
                    seen.dropped++;
                    cut = true;
                    break;
                  }
                } else {
                  // A row seen before it is taken in waits at the engine for its room.
                  await control.room.ask(row);
                  control.room.take(row);
                }
                if (random() < 0.3) await step();
                // Handed over, and kept by the reader unless it is past the result's limit.
                control.room.take(-row);
                if (kept + row > CAP) {
                  cut = true;
                  break;
                }
                room.take(row);
                kept += row;
              }
              return { value: kept, cut };
            } finally {
              run.connection = null;
              pool.release(connection, true);
            }
          } finally {
            control.dispose();
          }
        },
      );
      // Its result is held while it is written, then given back.
      run.room = room;
      room.hold?.shrink(room.taken);
      for (let writes = upTo(30); writes > 0; writes--) await step();
      room.release();
      rooms.delete(room);
      run.outcome = "answered";
      seen.answered++;
    } catch (error) {
      // Its room was given back as its attempt failed.
      if (run.room !== null) rooms.delete(run.room);
      run.outcome =
        error instanceof MemoryRefusal
          ? `refused (${error.why})`
          : ((error as { code?: string }).code ?? String(error));
    }
    if (run.attempts > 1) seen.secondAttempts++;
  };

  const runs: Run[] = Array.from({ length: setup.runs }, (_, index) => ({
    index,
    person: PEOPLE[index % PEOPLE.length] ?? null,
    waitsFor: null,
    connection: null,
    room: null,
    attempts: 0,
    statements: 0,
    abort: new AbortController(),
    cancelAt: random() < 0.15 ? upTo(setup.runs * 40) : null,
    cancelled: false,
    outcome: null,
  }));

  const check = () => {
    seen.checks++;
    seen.mostHeld = Math.max(seen.mostHeld, memory.held);
    if (memory.held > setup.limit) fail("held", `${memory.held} of ${setup.limit}`);
    const byPerson = new Map<MemoryPerson, number>();
    for (const [room, person] of rooms) {
      byPerson.set(person, (byPerson.get(person) ?? 0) + room.held);
      if (room.taken > room.held && room.taken <= CAP) {
        fail("a room", `took ${room.taken} in a hold of ${room.held}`);
      }
    }
    for (const person of PEOPLE) {
      const theirs = byPerson.get(person) ?? 0;
      if (memory.heldBy(person) !== theirs) {
        fail(
          "a person",
          `${person} is counted ${memory.heldBy(person)}, their rooms hold ${theirs}`,
        );
      }
    }
    let out = 0;
    for (const run of runs) {
      if (run.connection !== null) out++;
      if (run.waitsFor === "memory" && run.connection !== null) {
        fail(`run ${run.index}`, "waits for memory holding a connection");
      }
      if (run.waitsFor === "connection") seen.waitingForConnection++;
      if (run.waitsFor === "connection" && (run.room?.held ?? 0) > 0) {
        fail(`run ${run.index}`, `waits for a connection holding ${run.room?.held} bytes`);
      }
      if (run.statements > 2) fail(`run ${run.index}`, `sent ${run.statements} statements`);
    }
    if (out > setup.connections) fail("connections", `${out} out of ${setup.connections}`);
    if (memory.aheadWhileStarting > 0) {
      fail("room ahead", "given to a result while a run waited to start");
      memory.aheadWhileStarting = 0;
    }
  };

  const all = Promise.all(runs.map(one));
  /** Lets everything a step woke run until it waits again: on memory, on a connection, or on its next step. */
  const settled = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const begun = seen.steps;
  for (;;) {
    await settled();
    check();
    if (runs.every((run) => run.outcome !== null)) break;
    const at = seen.steps - begun;
    for (const run of runs) {
      if (run.cancelAt !== null && run.cancelAt <= at && !run.cancelled && run.outcome === null) {
        run.cancelled = true;
        seen.cancelled++;
        run.abort.abort();
      }
    }
    if (ready.length === 0) {
      await settled();
      if (ready.length === 0 && runs.some((run) => run.outcome === null)) {
        const waiting = runs
          .filter((run) => run.outcome === null)
          .map((run) => `${run.index}:${run.waitsFor ?? "room"}`);
        fail("standstill", `no run can move; waiting: ${waiting.join(" ")}`);
        for (const run of runs) run.abort.abort();
        await settled();
        break;
      }
      continue;
    }
    const [next] = ready.splice(upTo(ready.length - 1), 1);
    next?.();
    seen.steps++;
    if (seen.steps - begun > MOST_STEPS) {
      fail("steps", "the trial does not end");
      for (const run of runs) run.abort.abort();
      // What still waits on a step is let through to its end.
      for (let rounds = 0; rounds < 1_000 && runs.some((run) => run.outcome === null); rounds++) {
        for (const go of ready.splice(0)) go();
        await settled();
      }
      break;
    }
  }
  await all;
  for (const run of runs) {
    const wanted = run.cancelled ? ["answered", "query-cancelled"] : ["answered"];
    if (!wanted.includes(run.outcome ?? "")) {
      fail(`run ${run.index}`, `ended ${run.outcome}${run.cancelled ? ", cancelled" : ""}`);
    }
  }
  if (memory.held !== 0) fail("the end", `${memory.held} bytes held`);
  if (memory.waiting !== 0) fail("the end", `${memory.waiting} waiting`);
  for (const person of PEOPLE) {
    if (memory.heldBy(person) !== 0) fail("the end", `${person} holds ${memory.heldBy(person)}`);
  }
  pool.close();
}

describe("the server's result memory, its rooms, and a source's connections together", () => {
  // Few connections and many, a small memory and a larger one: each is a different shortage.
  const shapes = [
    { limit: 256, connections: 1 },
    { limit: 256, connections: 3 },
    { limit: 256, connections: 64 },
    { limit: 512, connections: 2 },
    { limit: 512, connections: 5 },
    { limit: 512, connections: 64 },
  ];

  /** The trials of each shape, made once by whichever test asks first. */
  const made = new Map<number, Promise<Seen>>();
  const trialsOf = (at: number): Promise<Seen> => {
    const known = made.get(at);
    if (known) return known;
    const shape = shapes[at];
    if (!shape) throw new Error("No such shape.");
    const all = (async () => {
      const seen = nothingSeen();
      for (let round = 0; round < 4; round++) {
        const seed = round * shapes.length + at + 1;
        await trial({ seed, ...shape, runs: 20 + ((seed * 7) % 41) }, seen);
      }
      return seen;
    })();
    made.set(at, all);
    return all;
  };

  it.each(shapes.map((shape, at) => ({ ...shape, at })))(
    "hold their rules at every step of every seeded trial, and no trial stands still: $limit bytes, $connections connections",
    async ({ at }) => {
      expect((await trialsOf(at)).failures).toEqual([]);
    },
  );

  it("met in those trials what the rules are for", async () => {
    const each: Seen[] = [];
    for (const at of shapes.keys()) each.push(await trialsOf(at));
    const sum = (what: Exclude<keyof Seen, "failures">) =>
      each.reduce((total, seen) => total + seen[what], 0);
    // Each of these is a count of times, not a time.
    expect({
      reachedTheLimit: each.some((seen) => seen.mostHeld > 500),
      waitedForMemory: sum("waitedForMemory") > 100,
      waitedForConnection: sum("waitingForConnection") > 1_000,
      gaveBack: sum("gaveBack") > 100,
      ranAgain: sum("secondAttempts") > 10,
      cancelled: sum("cancelled") > 30,
      dropped: sum("dropped") > 10,
      answered: sum("answered") > 500,
    }).toEqual({
      reachedTheLimit: true,
      waitedForMemory: true,
      waitedForConnection: true,
      gaveBack: true,
      ranAgain: true,
      cancelled: true,
      dropped: true,
      answered: true,
    });
  });
});
