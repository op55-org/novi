import { NoviError } from "@novi/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardLine } from "../src/features/public/line.ts";

beforeEach(() => {
  vi.useFakeTimers();
  // In the middle: a wait is as long as it is said to be.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const busy = (details?: { retryAfterSeconds: number }) =>
  new NoviError("rate-limited", "Busy. Try again in a moment.", details && { details });

/** As many as a page asks for at once. */
const FIRST = [..."abcdefghijkl"];

/** A line, and the cards it asks for: each named by how far down the page it is, until the test answers. */
function cards() {
  const line = new CardLine();
  const asked: string[] = [];
  const answers = new Map<
    string,
    { resolve: (value: string) => void; reject: (error: unknown) => void }
  >();
  const settle = async (work: () => void) => {
    work();
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    line,
    asked,
    /** Puts a card in line whose top is `top` pixels from the window's. */
    add: (name: string, top = 0, signal = new AbortController().signal) => {
      const element = document.createElement("section");
      element.getBoundingClientRect = () => new DOMRect(0, top, 100, 100);
      const answer = line.ask(element, signal, () => {
        asked.push(name);
        return new Promise<string>((resolve, reject) => answers.set(name, { resolve, reject }));
      });
      answer.catch(() => undefined);
      return answer;
    },
    answer: (name: string) => settle(() => answers.get(name)?.resolve(name)),
    fail: (name: string, error: unknown) => settle(() => answers.get(name)?.reject(error)),
    pass: (ms = 0) => vi.advanceTimersByTimeAsync(ms),
  };
}

describe("the cards of a public page in line", () => {
  it("are asked for twelve at once, and then the nearest to the window first", async () => {
    const { add, asked, answer, pass } = cards();
    const far = window.innerHeight;
    add("below", far + 300);
    for (const name of FIRST) add(name);
    await pass();
    expect(asked).toEqual(FIRST);
    add("above", -400);
    add("lower", far + 900);
    add("scrolled to", 200);
    await pass();
    expect(asked).toHaveLength(12);
    for (const name of FIRST) await answer(name);
    expect(asked.slice(12)).toEqual(["scrolled to", "below", "above", "lower"]);
  });

  it("are two at a time once the link is busy, and one of those is asked for again, later each time, until it says so", async () => {
    const { add, asked, answer, fail, pass } = cards();
    const [refused] = [...FIRST, "waiting", "last"].map((name) => add(name));
    await pass();
    await fail("a", busy());
    await pass(60_000);
    // Back in line, and nothing takes the places that are given back while more than two are asked for.
    for (const name of FIRST.slice(1, 10)) await answer(name);
    expect(asked).toEqual(FIRST);
    await answer("k");
    await answer("l");
    expect(asked.slice(12)).toEqual(["waiting", "last"]);
    await answer("last");
    // Chance makes a wait up to half shorter.
    vi.spyOn(Math, "random").mockReturnValueOnce(0);
    for (const wait of [1000, 4000, 8000]) {
      await fail("a", busy());
      const before = asked.length;
      await pass(wait - 1);
      expect(asked).toHaveLength(before);
      await pass(1);
      expect(asked.slice(before)).toEqual(["a"]);
    }
    await fail("a", busy());
    await expect(refused).rejects.toMatchObject({ code: "rate-limited" });
    // The time before it went back in line is one of its five.
    expect(asked.filter((name) => name === "a")).toHaveLength(5);
    // Its place is free again.
    add("next");
    await pass();
    expect(asked.at(-1)).toBe("next");
  });

  it.each(["drop", "leave"])(
    "are not asked for when their place comes as they %s, and give it back",
    async (how) => {
      const { line, add, asked, pass } = cards();
      const leaving = new AbortController();
      const answers = FIRST.map((name) => add(name, 0, leaving.signal));
      // Between the places given and what they are given for.
      queueMicrotask(() => (how === "drop" ? line.drop("gone") : leaving.abort("gone")));
      for (const answer of answers) await expect(answer).rejects.toBe("gone");
      expect(asked).toEqual([]);
      add("next");
      await pass();
      expect(asked).toEqual(["next"]);
    },
  );

  it("are not asked for again when the minute is used up, or for another failure", async () => {
    const { add, asked, fail, pass } = cards();
    const [spent, broken] = [add("spent"), add("broken")];
    await pass();
    await fail("spent", busy({ retryAfterSeconds: 40 }));
    await fail("broken", new NoviError("unavailable", "Broken."));
    await expect(spent).rejects.toMatchObject({ code: "rate-limited" });
    await expect(broken).rejects.toMatchObject({ code: "unavailable" });
    await pass(60_000);
    expect(asked).toEqual(["spent", "broken"]);
  });

  it("leave when nobody waits for them, or all together, wherever they wait", async () => {
    const { line, add, asked, answer, fail, pass } = cards();
    const leaving = new AbortController();
    const again = add("again");
    await pass();
    // Alone, so it waits with its place.
    await fail("again", busy());
    add("under way");
    const gone = add("gone", 0, leaving.signal);
    const waiting = add("waiting");
    await pass();
    leaving.abort("gone");
    await expect(gone).rejects.toBe("gone");
    line.drop("replaced");
    await expect(again).rejects.toBe("replaced");
    await expect(waiting).rejects.toBe("replaced");
    await answer("under way");
    await pass(60_000);
    expect(asked).toEqual(["again", "under way"]);
    // What is asked for since has the places they had.
    add("e");
    add("f");
    await pass();
    expect(asked.slice(2)).toEqual(["e", "f"]);
  });
});
