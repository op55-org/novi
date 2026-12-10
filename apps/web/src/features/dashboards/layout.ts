import { DASHBOARD_COLUMNS } from "@novi/core";

/**
 * The dashboard grid in the schema's units: 24 columns, rows of a fixed
 * height, a gap between cards. Viewing draws it with CSS grid and editing
 * with the grid library, at the same sizes, so entering the editor moves
 * nothing. Everything here is in grid units unless it says pixels.
 */

/** Columns of the grid. */
export const COLUMNS = DASHBOARD_COLUMNS;
/** Height of one row, in pixels. */
export const ROW_HEIGHT = 40;
/** Space between cards, in pixels (the 16 px step of the spacing scale). */
export const GAP = 16;

/** Where a card is: its left column and top row, from 0, and its width and height. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a card shows, as far as its size goes. */
export type CardShape = "number" | "chart" | "table" | "text" | "heading" | "link";

/** The size a new card gets: a number small, a chart medium, a table wide. */
export const DEFAULT_SIZES: Readonly<Record<CardShape, { w: number; h: number }>> = {
  number: { w: 6, h: 4 },
  chart: { w: 12, h: 7 },
  table: { w: 24, h: 8 },
  text: { w: 12, h: 3 },
  heading: { w: 24, h: 1 },
  link: { w: 8, h: 2 },
};

/** The smallest a card may be made, by what it shows. */
export const MIN_SIZES: Readonly<Record<CardShape, { w: number; h: number }>> = {
  number: { w: 3, h: 2 },
  chart: { w: 4, h: 3 },
  table: { w: 4, h: 3 },
  text: { w: 2, h: 1 },
  heading: { w: 2, h: 1 },
  link: { w: 2, h: 1 },
};

/** Whether two boxes share any cell. */
export function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** The first row below every box. */
export function bottomOf(boxes: readonly Box[]): number {
  return boxes.reduce((bottom, box) => Math.max(bottom, box.y + box.h), 0);
}

/**
 * The first free space for a box of `w` by `h`: the topmost, then leftmost
 * place where it overlaps nothing, reading the grid row by row.
 */
export function firstFreeSpot(
  boxes: readonly Box[],
  w: number,
  h: number,
): { x: number; y: number } {
  const width = Math.min(Math.max(1, w), COLUMNS);
  const limit = bottomOf(boxes);
  for (let y = 0; y <= limit; y++) {
    for (let x = 0; x + width <= COLUMNS; x++) {
      const candidate = { x, y, w: width, h };
      if (!boxes.some((box) => overlaps(box, candidate))) return { x, y };
    }
  }
  return { x: 0, y: limit };
}

/** Boxes in reading order: by row, then by column. */
export function readingOrder<T extends Box>(boxes: readonly T[]): T[] {
  return [...boxes].sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * The boxes with overlaps undone: in reading order, a box that overlaps one
 * placed before it moves down until it overlaps none. Boxes that overlap
 * nothing stay where they are.
 */
export function withoutOverlaps<T extends Box & { id: string }>(boxes: readonly T[]): T[] {
  const placed: T[] = [];
  for (const box of readingOrder(boxes)) {
    let next = box;
    while (placed.some((other) => overlaps(other, next))) next = { ...next, y: next.y + 1 };
    placed.push(next);
  }
  const byId = new Map(placed.map((box) => [box.id, box]));
  return boxes.map((box) => byId.get(box.id) ?? box);
}

/** A box kept inside the grid: within its columns, at least one cell, at most its width. */
export function clampBox(box: Box): Box {
  const w = Math.min(Math.max(1, Math.round(box.w)), COLUMNS);
  const x = Math.min(Math.max(0, Math.round(box.x)), COLUMNS - w);
  return {
    x,
    y: Math.max(0, Math.round(box.y)),
    w,
    h: Math.min(Math.max(1, Math.round(box.h)), 200),
  };
}

/** A card's height in pixels for `h` rows. */
export function rowsToPixels(h: number): number {
  return h * ROW_HEIGHT + Math.max(0, h - 1) * GAP;
}

/**
 * The boxes after one is put at a new place or size: it takes its place,
 * and any box it now overlaps moves down to make room, as when dragging.
 */
export function placeBox<T extends Box & { id: string }>(
  boxes: readonly T[],
  id: string,
  box: Box,
): T[] {
  const moving = boxes.find((candidate) => candidate.id === id);
  if (!moving) return [...boxes];
  const target = { ...moving, ...clampBox(box) };
  const placedBoxes: T[] = [target];
  for (const other of readingOrder(boxes.filter((candidate) => candidate.id !== id))) {
    let next = other;
    while (placedBoxes.some((done) => overlaps(done, next))) next = { ...next, y: next.y + 1 };
    placedBoxes.push(next);
  }
  const byId = new Map(placedBoxes.map((each) => [each.id, each]));
  return boxes.map((each) => byId.get(each.id) ?? each);
}

/**
 * The boxes packed to the top: in reading order, each moves up as far as it
 * can without overlapping one placed before it. This is what the editor's
 * grid does after every move on a packed dashboard, so the two agree.
 */
export function packUp<T extends Box & { id: string }>(boxes: readonly T[]): T[] {
  const placedBoxes: T[] = [];
  for (const box of readingOrder(boxes)) {
    let next = box;
    while (placedBoxes.some((done) => overlaps(done, next))) next = { ...next, y: next.y + 1 };
    while (next.y > 0 && !placedBoxes.some((done) => overlaps(done, { ...next, y: next.y - 1 }))) {
      next = { ...next, y: next.y - 1 };
    }
    placedBoxes.push(next);
  }
  const byId = new Map(placedBoxes.map((each) => [each.id, each]));
  return boxes.map((each) => byId.get(each.id) ?? each);
}

/** Whether boxes are packed to the top: packing them would move none. */
export function isPacked(boxes: readonly (Box & { id: string })[]): boolean {
  const packed = packUp(boxes);
  return packed.every((box, index) => box.y === boxes[index]?.y && box.x === boxes[index]?.x);
}

/**
 * Where the keyboard puts a card. On a packed dashboard a card cannot stand
 * a row lower with space above it, so moving down passes the card below
 * it, and moving up passes the one above, as dragging does there.
 */
export function keyboardPlace<T extends Box & { id: string }>(
  boxes: readonly T[],
  id: string,
  box: Box,
  packed: boolean,
): T[] {
  const placed = placeBox(boxes, id, box);
  if (!packed) return placed;
  const start = boxes.find((each) => each.id === id);
  if (!start || box.y === start.y || box.w !== start.w || box.h !== start.h) return packUp(placed);
  const step = box.y > start.y ? 1 : -1;
  for (let y = box.y; y >= 0 && y <= bottomOf(boxes) + 1; y += step) {
    const tried = packUp(placeBox(boxes, id, { ...box, y }));
    const at = tried.find((each) => each.id === id);
    if (at && at.y !== start.y) return tried;
  }
  return packUp(placed);
}

/**
 * The boxes after one moves a step in reading order, the order a phone
 * stacks cards in: it trades places with the box before it (`step` -1) or
 * after it (`step` 1), each keeping its size, and boxes either now overlaps
 * move down to make room. Where the two sizes do not let them trade places
 * and keep every other box in its order (once packed, for a dashboard kept
 * packed), they trade their whole boxes, sizes too, which keeps the
 * arrangement exactly. Null when there is no box that way.
 */
export function stepInReadingOrder<T extends Box & { id: string }>(
  boxes: readonly T[],
  id: string,
  step: -1 | 1,
  packed: boolean,
): T[] | null {
  const order = readingOrder(boxes);
  const at = order.findIndex((box) => box.id === id);
  const one = order[at];
  const other = order[at + step];
  if (one === undefined || other === undefined) return null;
  const wanted = order.map((box) => box.id);
  wanted[at] = other.id;
  wanted[at + step] = one.id;
  const settled = (next: T[]) => (packed ? packUp(next) : next);
  const kept = (next: T[]) => readingOrder(next).every((box, index) => box.id === wanted[index]);
  const traded = settled(
    withoutOverlaps(
      boxes.map((box) =>
        box.id === one.id
          ? { ...box, x: Math.min(other.x, COLUMNS - box.w), y: other.y }
          : box.id === other.id
            ? { ...box, x: Math.min(one.x, COLUMNS - box.w), y: one.y }
            : box,
      ),
    ),
  );
  if (kept(traded)) return traded;
  return boxes.map((box) =>
    box.id === one.id
      ? { ...box, x: other.x, y: other.y, w: other.w, h: other.h }
      : box.id === other.id
        ? { ...box, x: one.x, y: one.y, w: one.w, h: one.h }
        : box,
  );
}

/** Where a card added on a phone goes: below every card, at the left, so it is last on a phone. */
export function endSpot(boxes: readonly Box[]): { x: number; y: number } {
  return { x: 0, y: bottomOf(boxes) };
}
