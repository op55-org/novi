/**
 * Placing a timeline's bars: each lane holds as many lines as it needs for
 * no two of its bars to overlap, the bars taken by when they start and
 * each put on the first line free by then.
 */

/** A bar to place, in the order of the result's rows. */
export interface Bar {
  /** Its row of the chart's table. */
  row: number;
  /** Its lane, by its place among them. */
  lane: number;
  /** Where it is drawn from and to, in epoch milliseconds. */
  from: number;
  to: number;
}

/** A bar placed on one of its lane's lines. */
export interface Placed<B extends Bar> {
  bar: B;
  /** The line of its lane, from the top. */
  line: number;
}

/** The bars with room, and how many lines each lane drawn takes. */
export interface Lanes<B extends Bar> {
  placed: Placed<B>[];
  lines: { lane: number; count: number }[];
  /** The bars with no line to stand on. */
  left: B[];
}

/**
 * Places bars on at most `most` lines. Every lane has one line while there
 * are lines for all, the first lanes where there are not; the lines left
 * go round the lanes that need more, one at a time.
 */
export function placeBars<B extends Bar>(bars: readonly B[], most: number): Lanes<B> {
  const byLane = new Map<number, B[]>();
  for (const bar of bars) {
    const own = byLane.get(bar.lane);
    if (own === undefined) byLane.set(bar.lane, [bar]);
    else own.push(bar);
  }
  const wanted = [...byLane]
    .sort(([a], [b]) => a - b)
    .map(([lane, own]) => ({ lane, ...linesFor(own, most) }));
  const lines = wanted.slice(0, most).map(({ lane, count }) => ({ lane, count: 1, wants: count }));
  let spare = most - lines.length;
  for (let gave = true; gave && spare > 0; ) {
    gave = false;
    for (const own of lines) {
      if (spare === 0) break;
      if (own.count === own.wants) continue;
      own.count++;
      spare--;
      gave = true;
    }
  }
  const room = new Map(lines.map(({ lane, count }) => [lane, count]));
  const placed: Placed<B>[] = [];
  const left: B[] = [];
  for (const { lane, at } of wanted) {
    for (const { bar, line } of at) {
      if (line < (room.get(lane) ?? 0)) placed.push({ bar, line });
      else left.push(bar);
    }
  }
  placed.sort((a, b) => a.bar.row - b.bar.row);
  return { placed, lines: lines.map(({ lane, count }) => ({ lane, count })), left };
}

/**
 * The line each of a lane's bars stands on, the first free when it starts,
 * and how many lines that takes, up to `most`: a bar past them has none.
 */
function linesFor<B extends Bar>(
  bars: readonly B[],
  most: number,
): { at: Placed<B>[]; count: number } {
  const ends: number[] = [];
  const at = [...bars]
    .sort((a, b) => a.from - b.from || a.to - b.to || a.row - b.row)
    .map((bar) => {
      let line = ends.findIndex((end) => end <= bar.from);
      if (line === -1) line = ends.length;
      if (line < most) ends[line] = bar.to;
      return { bar, line };
    });
  return { at, count: ends.length };
}
