import { describe, expect, it } from "vitest";
import {
  firstFreeSpot,
  isPacked,
  keyboardPlace,
  packUp,
  placeBox,
  readingOrder,
  rowsToPixels,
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
