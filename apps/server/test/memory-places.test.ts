import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { type MemoryHold, MemoryRefusal, ResultMemory } from "../src/pipeline/memory.ts";

/**
 * A run's place in the line for the room it takes once it can read
 * (`ResultMemory.place`): taken at once, by a run holding its connection,
 * or waited for by a run holding nothing. Bytes here are small numbers
 * against a memory of 100 whose first grant is 10.
 */

const never = new AbortController().signal;

/** Lets what a settled promise woke run. */
const turnOver = () => new Promise((resolve) => setImmediate(resolve));

/** Whether `wait` has ended, and how, once what was woken has run. */
async function stateOf(wait: Promise<void>): Promise<"waiting" | "its turn" | "refused"> {
  let state: "waiting" | "its turn" | "refused" = "waiting";
  wait.then(
    () => {
      state = "its turn";
    },
    () => {
      state = "refused";
    },
  );
  await turnOver();
  return state;
}

describe("a run's place in the line for its room", () => {
  it("is taken at once where the server has the room, and has then left the line", () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const place = memory.firstPlace("ada", 50);
    const hold = place.take();
    expect({ hold: hold?.bytes, held: memory.held, ada: memory.heldBy("ada") }).toEqual({
      hold: 10,
      held: 10,
      ada: 10,
    });
    expect(memory.waiting).toBe(0);
    // Taken once: the place gives nothing more.
    expect(place.take()).toBeNull();
    expect(memory.held).toBe(10);
    hold?.release();
    expect(memory.held).toBe(0);
  });

  it("is a first grant no larger than its result's limit, or the bytes asked, at most the whole limit", () => {
    const memory = new ResultMemory(100, 600_000, 10);
    expect(memory.firstPlace("ada", 4).take()?.bytes).toBe(4);
    expect(memory.place("bo", 30).take()?.bytes).toBe(30);
    expect(memory.place("cy", 500).take()).toBeNull();
    expect(memory.held).toBe(34);
  });

  it("holds nothing while it waits for its turn, and takes its room only when its run comes for it", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const place = memory.firstPlace("ada", 50);
    expect(place.take()).toBeNull();
    const turn = place.turn(never);
    expect(await stateOf(turn)).toBe("waiting");
    expect({ held: memory.held, ada: memory.heldBy("ada"), starting: memory.starting }).toEqual({
      held: 95,
      ada: 0,
      starting: 1,
    });
    others.shrink(80);
    expect(await stateOf(turn)).toBe("its turn");
    // Told, and still holding nothing: its run has a connection to take first.
    expect({ held: memory.held, ada: memory.heldBy("ada"), starting: memory.starting }).toEqual({
      held: 80,
      ada: 0,
      starting: 0,
    });
    const hold = place.take();
    expect({ hold: hold?.bytes, held: memory.held, waiting: memory.waiting }).toEqual({
      hold: 10,
      held: 90,
      waiting: 0,
    });
  });

  it("keeps the room the line reached it with from those behind it, until it takes it or leaves", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const first = memory.firstPlace("ada", 50);
    const second = memory.firstPlace("bo", 50);
    expect([first.take(), second.take()]).toEqual([null, null]);
    const turns = [first.turn(never), second.turn(never)];
    // Room for one of them.
    others.shrink(85);
    expect(await Promise.all(turns.map(stateOf))).toEqual(["its turn", "waiting"]);
    // The one behind does not take it, nor a result of a known size that comes now.
    expect(second.take()).toBeNull();
    const known = await memory.reserve("cy", 10, never, performance.now()).then(
      () => "held",
      (error: unknown) => (error instanceof MemoryRefusal ? error.why : "failed"),
    );
    expect({ known, held: memory.held }).toEqual({ known: "waited", held: 85 });
    // It leaves without its room: the one behind has its turn, and takes it.
    first.leave();
    expect(await stateOf(turns[1] as Promise<void>)).toBe("its turn");
    expect(second.take()?.bytes).toBe(10);
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 95, waiting: 0 });
  });

  it("gives its room up to a result that grows, and waits again in its place", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 55, never);
    const growing = await memory.reserve("bo", 40, never);
    const place = memory.firstPlace("ada", 50);
    const behind = memory.firstPlace("cy", 50);
    expect([place.take(), behind.take()]).toEqual([null, null]);
    const turn = place.turn(never);
    growing.shrink(30);
    expect(await stateOf(turn)).toBe("its turn");
    // A row in hand of the running result takes the room first: finishing comes before starting.
    expect(growing.growNow(40)).toBe(true);
    expect(place.take()).toBeNull();
    const again = place.turn(never);
    expect(await stateOf(again)).toBe("waiting");
    others.shrink(45);
    expect(await stateOf(again)).toBe("its turn");
    // Still before the one that asked after it.
    expect(behind.take()).toBeNull();
    expect(place.take()?.bytes).toBe(10);
  });

  it("lets no result take room ahead of its rows while a run waits to start, nor out of what the line keeps", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 55, never);
    const growing = await memory.reserve("bo", 40, never);
    const place = memory.firstPlace("ada", 50);
    expect(place.take()).toBeNull();
    // A run waits to start: nothing ahead of need, though a row in hand has its room.
    expect(growing.growNow(45, true)).toBe(false);
    expect(growing.growNow(45)).toBe(true);
    expect(memory.held).toBe(100);
    // Reached with its room there: what the line keeps for it is not spare either.
    const turn = place.turn(never);
    others.shrink(30);
    expect(await stateOf(turn)).toBe("its turn");
    expect(memory.held).toBe(75);
    expect(growing.growNow(65, true)).toBe(false);
    expect(growing.growNow(60, true)).toBe(true);
    expect(place.take()?.bytes).toBe(10);
    expect(memory.held).toBe(100);
  });

  it("is refused once its wait runs out, in the words of what stood in its way, and leaves the line", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const place = memory.firstPlace("ada", 50);
    const behind = memory.firstPlace("bo", 50);
    expect([place.take(), behind.take()]).toEqual([null, null]);
    const refused = await place.turn(never, performance.now()).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MemoryRefusal);
    expect(refused).toMatchObject({
      why: "waited",
      ownShare: false,
      message: expect.stringMatching(/The server is busy holding other large results/),
    });
    expect(memory.waiting).toBe(1);
    // Out of the line: the room that comes is the next one's.
    others.shrink(85);
    expect(place.take()).toBeNull();
    expect(behind.take()?.bytes).toBe(10);
  });

  it("is refused in the words of its person's own results where their share stood in its way", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const own = await memory.reserve("ada", 45, never);
    const place = memory.firstPlace("ada", 50);
    expect(place.take()).toBeNull();
    // Another person is not held up behind it.
    expect(memory.firstPlace("bo", 50).take()?.bytes).toBe(10);
    const refused = await place.turn(never, performance.now()).catch((error: unknown) => error);
    expect(refused).toMatchObject({ why: "waited", ownShare: true });
    own.release();
  });

  it("ends its wait when its run is cancelled, or leaves", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    await memory.reserve(null, 95, never);
    const controller = new AbortController();
    const cancelled = memory.firstPlace("ada", 50);
    const left = memory.firstPlace("bo", 50);
    expect([cancelled.take(), left.take()]).toEqual([null, null]);
    const waits = [cancelled.turn(controller.signal), left.turn(never)];
    controller.abort();
    left.leave();
    const ends = await Promise.all(
      waits.map((wait) => wait.catch((error: unknown) => (error as { code?: string }).code)),
    );
    expect(ends).toEqual(["query-cancelled", "query-cancelled"]);
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 95, waiting: 0 });
  });
});

describe("a refusal made as another run gives its room back", () => {
  it("keeps nothing of that run, however long it is remembered", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const memory = new ResultMemory(100, 600_000, 10);
    /** A run whose answer is written, and what it held of it. */
    class Finished {
      readonly answer = new Array(1_000).fill("row");
      readonly hold: MemoryHold;
      constructor(hold: MemoryHold) {
        this.hold = hold;
      }
      end() {
        this.hold.release();
      }
    }
    const growing = [await memory.reserve("ada", 30, never), await memory.reserve("bo", 30, never)];
    let finished: Finished | null = new Finished(await memory.reserve("cy", 40, never));
    const kept = new WeakRef(finished);
    // Both wait for more than there is once the third is done: the younger is refused then.
    const waits = growing.map((hold) => hold.grow(80, never).catch((error: unknown) => error));
    finished.end();
    finished = null;
    const refusal = await waits[1];
    expect(refusal).toMatchObject({ why: "standstill" });
    // A reference read in one turn holds its object to the turn's end.
    await new Promise((resolve) => setTimeout(resolve));
    collect();
    expect(kept.deref()).toBeUndefined();
    expect((refusal as Error).stack).toContain("end");
  });
});

describe("a run's age in the line", () => {
  it("is its first ask's, so a standstill refuses the run that asked last, whichever took its grant first", async () => {
    const memory = new ResultMemory(100, 600_000, 50);
    const [first, second] = [memory.arrival(), memory.arrival()];
    // The run that asked second brings its connection, and takes its grant, first.
    const later = memory.firstPlace("bo", 100, second).take();
    const earlier = memory.firstPlace("ada", 100, first).take();
    expect([later?.bytes, earlier?.bytes]).toEqual([50, 50]);
    const ends: string[] = [];
    const told = (who: string, grows: Promise<void> | undefined) =>
      grows?.then(
        () => ends.push(`${who} grew`),
        (error: unknown) => ends.push(`${who} refused for a ${(error as MemoryRefusal).why}`),
      );
    told("the earlier", earlier?.grow(60, never));
    told("the later", later?.grow(60, never));
    await turnOver();
    expect(ends).toEqual(["the later refused for a standstill"]);
    later?.release();
    await turnOver();
    expect(ends).toEqual(["the later refused for a standstill", "the earlier grew"]);
    expect(earlier?.bytes).toBe(60);
  });

  it("stands a place before those that asked after it, whenever it joins the line", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const old = memory.arrival();
    const others = await memory.reserve(null, 100, never);
    // A run that asked later waits for its first grant.
    const younger = memory.firstPlace("bo", 50);
    expect(younger.take()).toBeNull();
    // The older run joins the line after it, for its whole limit.
    const whole = memory.place("ada", 50, old);
    expect(whole.take()).toBeNull();
    // Room for the younger's first grant, not for the older's limit: the line stops at the older.
    others.shrink(80);
    expect(younger.take()).toBeNull();
    others.shrink(40);
    expect(whole.take()?.bytes).toBe(50);
    expect(younger.take()?.bytes).toBe(10);
  });
});
