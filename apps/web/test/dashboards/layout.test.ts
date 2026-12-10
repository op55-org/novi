import { describe, expect, it } from "vitest";
import {
  firstFreeSpot,
  isPacked,
  keyboardPlace,
  packUp,
  placeBox,
  readingOrder,
  rowsToPixels,
  stepInReadingOrder,
  withoutOverlaps,
} from "../../src/features/dashboards/layout.ts";

const box = (id: string, x: number, y: number, w: number, h: number) => ({ id, x, y, w, h });

describe("the dashboard grid", () => {
  it("finds the topmost, then leftmost, free space", () => {
    const boxes = [box("a", 0, 0, 12, 4), box("b", 12, 0, 6, 2)];
    expect(firstFreeSpot(boxes, 6, 2)).toEqual({ x: 18, y: 0 });
    expect(firstFreeSpot(boxes, 12, 2)).toEqual({ x: 12, y: 2 });
    expect(firstFreeSpot(boxes, 24, 1)).toEqual({ x: 0, y: 4 });
    expect(firstFreeSpot([], 30, 1)).toEqual({ x: 0, y: 0 });
  });

  it("reads boxes by row, then column", () => {
    const boxes = [box("c", 0, 4, 6, 2), box("b", 12, 0, 6, 2), box("a", 0, 0, 6, 2)];
    expect(readingOrder(boxes).map((each) => each.id)).toEqual(["a", "b", "c"]);
  });

  it("undoes overlaps by moving the later box down", () => {
    const boxes = [box("a", 0, 0, 12, 4), box("b", 6, 2, 12, 4)];
    expect(withoutOverlaps(boxes)).toEqual([box("a", 0, 0, 12, 4), box("b", 6, 4, 12, 4)]);
  });

  it("makes room for a box put at a new place", () => {
    const boxes = [box("a", 0, 0, 12, 4), box("b", 12, 0, 12, 4), box("c", 0, 4, 24, 2)];
    const placed = placeBox(boxes, "c", { x: 0, y: 0, w: 24, h: 2 });
    expect(placed).toEqual([box("a", 0, 2, 12, 4), box("b", 12, 2, 12, 4), box("c", 0, 0, 24, 2)]);
  });

  it("packs boxes to the top and knows when they are", () => {
    const loose = [box("a", 0, 3, 12, 4), box("b", 12, 0, 12, 4), box("c", 0, 10, 24, 2)];
    expect(isPacked(loose)).toBe(false);
    const packed = packUp(loose);
    expect(packed).toEqual([box("a", 0, 0, 12, 4), box("b", 12, 0, 12, 4), box("c", 0, 4, 24, 2)]);
    expect(isPacked(packed)).toBe(true);
  });

  it("moves a card past the one below it with the keyboard on a packed dashboard", () => {
    const boxes = [box("a", 0, 0, 24, 2), box("b", 0, 2, 24, 3)];
    // One row down would leave space above it, which packing takes back; it passes "b" instead.
    const down = keyboardPlace(boxes, "a", { x: 0, y: 1, w: 24, h: 2 }, true);
    expect(down).toEqual([box("a", 0, 3, 24, 2), box("b", 0, 0, 24, 3)]);
    const up = keyboardPlace(down, "a", { x: 0, y: 2, w: 24, h: 2 }, true);
    expect(up).toEqual(boxes);
    // Laid out freely, a row is a row.
    expect(keyboardPlace(boxes, "a", { x: 0, y: 1, w: 24, h: 2 }, false)).toEqual([
      box("a", 0, 1, 24, 2),
      box("b", 0, 3, 24, 3),
    ]);
  });

  it("measures rows with the gaps between them", () => {
    expect(rowsToPixels(1)).toBe(40);
    expect(rowsToPixels(4)).toBe(4 * 40 + 3 * 16);
  });
});

/** A small generator of numbers, so a failing case can be run again from its seed. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state % below;
  };
}

/** A layout of `count` cards placed one by one at the first free space, as the editor places them. */
function randomLayout(seed: number, count: number) {
  const next = numbers(seed);
  const sizes = [
    [6, 4],
    [12, 7],
    [24, 8],
    [12, 3],
    [24, 1],
    [8, 2],
    [4, 5],
  ] as const;
  const boxes: ReturnType<typeof box>[] = [];
  for (let index = 0; index < count; index++) {
    const [w, h] = sizes[next(sizes.length)] ?? [6, 4];
    const spot = firstFreeSpot(boxes, w, h);
    // Some are put lower than they could be, leaving gaps.
    boxes.push(box(`c${index}`, spot.x, spot.y + (next(4) === 0 ? next(3) : 0), w, h));
  }
  return withoutOverlaps(boxes);
}

describe("moving a card a step on a phone", () => {
  it("trades places with its neighbour, each keeping its size where they fit", () => {
    const boxes = [box("a", 0, 0, 12, 7), box("b", 12, 0, 12, 7), box("c", 0, 7, 24, 8)];
    const moved = stepInReadingOrder(boxes, "b", -1, true);
    expect(moved).toEqual([box("a", 12, 0, 12, 7), box("b", 0, 0, 12, 7), box("c", 0, 7, 24, 8)]);
    expect(stepInReadingOrder(boxes, "a", -1, true)).toBeNull();
    expect(stepInReadingOrder(boxes, "c", 1, true)).toBeNull();
  });

  it("moves a chart above a heading, the heading making room below it", () => {
    const boxes = [box("title", 0, 0, 24, 1), box("chart", 0, 1, 12, 7)];
    const moved = stepInReadingOrder(boxes, "chart", -1, false) ?? [];
    expect(readingOrder(moved).map((each) => each.id)).toEqual(["chart", "title"]);
    expect(moved.find((each) => each.id === "chart")).toEqual(box("chart", 0, 0, 12, 7));
  });

  it("moves exactly one step, keeping every other card's order, on any layout, packed or not", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const layout = randomLayout(seed, 2 + (seed % 7));
      for (const packed of [false, true]) {
        const boxes = packed ? packUp(layout) : layout;
        const order = readingOrder(boxes).map((each) => each.id);
        for (const [index, id] of order.entries()) {
          for (const step of [-1, 1] as const) {
            const moved = stepInReadingOrder(boxes, id, step, packed);
            if (index + step < 0 || index + step >= order.length) {
              expect(moved, `seed ${seed}`).toBeNull();
              continue;
            }
            if (moved === null) throw new Error(`seed ${seed}: ${id} could not move ${step}`);
            const wanted = [...order];
            wanted[index] = order[index + step] ?? "";
            wanted[index + step] = id;
            // As the editor leaves it: packed again when it keeps the dashboard packed.
            const settled = packed ? packUp(moved) : moved;
            expect(
              readingOrder(settled).map((each) => each.id),
              `seed ${seed}`,
            ).toEqual(wanted);
            // Nothing overlaps, and nothing leaves the grid.
            for (const a of settled) {
              expect(a.x + a.w, `seed ${seed}`).toBeLessThanOrEqual(24);
              for (const b of settled) {
                if (a.id !== b.id) {
                  const overlap =
                    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
                  expect(overlap, `seed ${seed}: ${a.id} over ${b.id}`).toBe(false);
                }
              }
            }
          }
        }
      }
    }
  });
});
