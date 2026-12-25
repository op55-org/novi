/** Hexagons along one axis: the extent they are laid over, and how many it is split into. */
export interface HexAxis {
  low: number;
  high: number;
  count: number;
}

/**
 * About `count` hexagons from `low` to `high`, as many as the doubles there
 * can tell the corners of apart: Herceg refuses a grid of more. The corners
 * nearest one another stand a part of a hexagon apart: half of one across,
 * a sixth up.
 */
export function hexAxis(low: number, high: number, count: number, parts: 2 | 6): HexAxis {
  const far = Math.max(Math.abs(low), Math.abs(high)) + (high - low);
  // Twice what Herceg asks, so its own rounding cannot fall short of it.
  const finest = 8 * parts * Number.EPSILON * far;
  const end = Math.max(high, low + finest);
  return { low, high: end, count: Math.max(1, Math.min(count, Math.floor((end - low) / finest))) };
}

/** A hexagon with rows in it: its center, and its rows of the table. */
export interface Hexagon {
  x: number;
  y: number;
  rows: number[];
}

/**
 * Which hexagon each row is in, as Herceg puts them ("Hexagonal bins" in
 * its guide): their centers stand on two lattices, whole and offset by half
 * a hexagon each way, and a row is in the hexagon whose center is nearest;
 * of centers as near, the whole lattice's, and of one lattice's, the lower
 * column and row. Herceg adds up doubles alone, so a hexagon's rows have
 * to be known here to add up their digits.
 */
export function hexagonsOf(
  places: { x: ArrayLike<number>; y: ArrayLike<number> },
  rows: readonly number[],
  { x, y }: { x: HexAxis; y: HexAxis },
): Hexagon[] {
  const along = (value: number, { low, high, count }: HexAxis) =>
    (value - low) / ((high - low) / count);
  const within = (index: number, most: number) => Math.min(Math.max(index, 0), most);
  const at = (index: number, { low, high, count }: HexAxis) => low + index * ((high - low) / count);
  const held = new Map<string, Hexagon>();
  for (const row of rows) {
    const u = along(places.x[row] ?? 0, x);
    const v = along(places.y[row] ?? 0, y);
    const whole = [within(Math.ceil(u - 0.5), x.count), within(Math.ceil(v - 0.5), y.count)];
    const offset = [
      within(Math.ceil(u) - 1, x.count - 1) + 0.5,
      within(Math.ceil(v) - 1, y.count - 1) + 0.5,
    ];
    // Rows of centers stand √3 columns apart, so hexagons are regular where cells are square.
    const from = ([column = 0, line = 0]: readonly number[]) =>
      (u - column) ** 2 + 3 * (v - line) ** 2;
    const center = from(whole) <= from(offset) ? whole : offset;
    const key = String(center);
    const own = held.get(key);
    if (own !== undefined) own.rows.push(row);
    else {
      const [column = 0, line = 0] = center;
      held.set(key, { x: at(column, x), y: at(line, y), rows: [row] });
    }
  }
  return [...held.values()];
}
