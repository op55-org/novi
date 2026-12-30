/**
 * Reading what a chart drew, from the SVG Herceg's static renderer writes
 * (its guide "Export": SVG): the shapes inside each plot, so a test can
 * compare the drawing itself with the result. Herceg writes a plot's marks
 * in a group clipped to the plot; bars, bins, and rectangles as boxes
 * (subpaths of four corners whose sides are all level or upright, corners
 * rounded by curves), lines as runs of straight segments, areas as closed
 * polygons, slices as subpaths with arcs, and points as circles. Text,
 * axes, gridlines, and legends are outside the plot's group.
 */

/** A rectangle on the drawing, in SVG pixels: left, top, right, bottom. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A filled box: a bar, a bin, a rectangle of a tree. */
export interface Box extends Rect {
  fill: string;
  /** Its fill's opacity: below 1 for a faint shape (a funnel's band between stages). */
  opacity: number;
  /** The plot it is drawn in: the rectangle its group is clipped to. */
  plot: Rect;
}

/** A run of straight segments: a line's piece between gaps. */
export interface Run {
  points: [number, number][];
  stroke: string;
  plot: Rect;
}

/** A closed polygon of straight sides: an area's piece between gaps. */
export interface Polygon {
  points: [number, number][];
  fill: string;
  plot: Rect;
}

/**
 * A slice of a pie or ring, a dial's arc, or a bubble (a path of two half
 * circles): its angles, clockwise from the top, in degrees, its outer
 * radius, and the center its arcs turn about.
 */
export interface Sector {
  from: number;
  to: number;
  r: number;
  cx: number;
  cy: number;
  fill: string;
  plot: Rect;
}

/** The symbols Herceg draws a point as (its guide "Marks", Points: `symbol`). */
export const SYMBOLS = [
  "circle",
  "square",
  "triangle",
  "diamond",
  "cross",
  "star",
  "wye",
  "triangle-down",
  "x",
] as const;

/**
 * A point as Herceg draws it: a circle (an SVG circle, or a path of two
 * half circles), or one of its other symbols, a closed outline of straight
 * sides centered on the point at the mean of its corners. A small closed
 * outline in a plot that is none of them is a shape the reader cannot
 * read (`symbol` undefined), never no point.
 */
export interface Glyph {
  x: number;
  y: number;
  /** Half its width or height, whichever is larger. */
  r: number;
  symbol: (typeof SYMBOLS)[number] | undefined;
  fill: string;
  plot: Rect;
}

/** A point: a circle's center and radius. */
export interface Dot {
  x: number;
  y: number;
  r: number;
  fill: string;
  plot: Rect;
}

/**
 * A text a chart writes, with where and how: Herceg writes the words on
 * its marks (values on bars, a slice's or a stage's name, a dial's
 * reading) inside a plot's group or with a halo (`paint-order="stroke"`)
 * over the marks; an axis' ticks and title in a group of tabular figures,
 * its title with a fill of its own; the chart's title larger and bolder.
 */
export interface Writing {
  /** Its lines, where it has several, apart by a line's end. */
  text: string;
  x: number;
  y: number;
  anchor: string;
  /** The plot it is drawn in, or undefined outside every plot. */
  plot: Rect | undefined;
  /** Written over the marks with a halo. */
  halo: boolean;
  /** Part of an axis: a tick, or (with `own`) a title. */
  axis: boolean;
  /** Whether it has a fill of its own, as an axis' title does. */
  own: boolean;
  /** Its font size and weight. */
  size: number;
  weight: number;
  /** Turned, as a title beside an axis is. */
  turned: boolean;
  /**
   * In the chart's own quiet color (the document's fill), as axes write
   * their ticks: a scale's numbers drawn in a plot (a radar's rings, a
   * dial's ends), not values.
   */
  muted: boolean;
}

/**
 * A continuous color scale as a legend draws it: a box filled with a
 * gradient of stops (`offset` from 0 to 1 along its length), and the
 * texts written at its two ends, the scale's lowest and highest values.
 */
export interface Ramp {
  stops: { offset: number; color: string }[];
  box: Rect;
  low: string | undefined;
  high: string | undefined;
}

/** What a chart drew inside its plots. */
export interface DrawingRead {
  plots: Rect[];
  boxes: Box[];
  runs: Run[];
  polygons: Polygon[];
  sectors: Sector[];
  dots: Dot[];
  /** Raster images in a plot (a heatmap's cells): not read. */
  images: number;
  /** Every closed shape in a plot small enough to be a point, read as a point's symbol (`Glyph`). */
  glyphs: Glyph[];
  /** The continuous color scales its legends draw. */
  ramps: Ramp[];
  /** The text alternative: the SVG's `<desc>`. */
  description: string;
  /** Every text the drawing writes, in order. */
  texts: string[];
  /** Every text the drawing writes, with where and how (see `Writing`). */
  writings: Writing[];
  /** The texts outside the plots (ticks, titles, legends), with where they are anchored. */
  labels: { text: string; x: number; y: number; anchor: string }[];
  /** The legend's entries: each swatch's color and the text written after it, where it stands. */
  legend: { fill: string; text: string; x: number; y: number }[];
  /**
   * A hidden value axis read another way (see `withHiddenAxesRead` in
   * `placed.ts`): the value at a pixel along a side, read off the same
   * chart drawn with the axis shown.
   */
  hidden?: (side: AxisSide, log: boolean) => ((pixel: number) => number) | undefined;
}

/** What reads each attribute, made once: a drawing has thousands of shapes, each read by a dozen. */
const ATTRIBUTES = new Map<string, RegExp>();

const attribute = (attributes: string, name: string): string | undefined => {
  let pattern = ATTRIBUTES.get(name);
  if (pattern === undefined) {
    pattern = new RegExp(`(?:^|\\s)${name}="([^"]*)"`);
    ATTRIBUTES.set(name, pattern);
  }
  return pattern.exec(attributes)?.[1];
};

const number = (attributes: string, name: string): number =>
  Number(attribute(attributes, name) ?? Number.NaN);

/** Text of an SVG text node, its entities read back. */
export const decoded = (text: string): string =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#34;", '"')
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    // Any other character written by its number ("&#60;0.001%").
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replaceAll("&amp;", "&");

/**
 * How far a level or upright side may lean, in pixels: Herceg writes each
 * step of a path to a tenth of a pixel, so a box's last side, closed back
 * to its start, can lean by one tenth.
 */
const SKEW = 0.15;

/** A shape's fill opacity, 1 where it gives none. */
function opacityOf(own: string): number {
  const value = Number(attribute(own, "fill-opacity") ?? "1");
  return Number.isFinite(value) ? value : 1;
}

/** Reads a chart's SVG. */
export function readDrawing(svg: string): DrawingRead {
  const clips = new Map<string, Rect>();
  for (const match of svg.matchAll(/<clipPath id="([^"]+)"><rect([^>]*)\/><\/clipPath>/g)) {
    const own = match[2] ?? "";
    const x = number(own, "x");
    const y = number(own, "y");
    clips.set(match[1] ?? "", {
      x0: x,
      y0: y,
      x1: x + number(own, "width"),
      y1: y + number(own, "height"),
    });
  }
  const read: DrawingRead = {
    plots: [...clips.values()],
    boxes: [],
    runs: [],
    polygons: [],
    sectors: [],
    dots: [],
    images: 0,
    glyphs: [],
    ramps: [],
    description: decoded(/<desc[^>]*>([^<]*)<\/desc>/.exec(svg)?.[1] ?? ""),
    texts: [...svg.matchAll(/<(?:text|tspan)[^>]*>([^<]+)</g)].map((match) =>
      decoded(match[1] ?? ""),
    ),
    writings: [],
    labels: [],
    legend: [],
  };
  // Gradients, by id: each stop's offset and color.
  const gradients = new Map<string, Ramp["stops"]>();
  for (const match of svg.matchAll(/<linearGradient id="([^"]+)"[^>]*>(.*?)<\/linearGradient>/g)) {
    const stops = [...(match[2] ?? "").matchAll(/<stop([^>]*)\/>/g)].map((stop) => ({
      offset: Number.parseFloat(attribute(stop[1] ?? "", "offset") ?? "0") / 100,
      color: (attribute(stop[1] ?? "", "stop-color") ?? "").toLowerCase(),
    }));
    gradients.set(match[1] ?? "", stops);
  }
  const ramps: Rect[] = [];
  const rampStops: Ramp["stops"][] = [];
  // A legend's swatches: small squares outside the plots, each before its text.
  const swatches: { x: number; y: number; size: number; fill: string }[] = [];
  // Groups open and close around the shapes: what each is clipped to, filled
  // with, and how the texts in it are written.
  interface Group {
    plot: Rect | undefined;
    fill: string | undefined;
    anchor: string | undefined;
    halo: boolean;
    axis: boolean;
    size: number | undefined;
    weight: number | undefined;
  }
  const stack: Group[] = [];
  const sizeOf = (own: string) => {
    const value = Number(attribute(own, "font-size") ?? Number.NaN);
    return Number.isFinite(value) ? value : undefined;
  };
  const quiet = attribute(/<svg\b([^>]*)>/.exec(svg)?.[1] ?? "", "fill");
  const weightOf = (own: string) => {
    const value = Number(attribute(own, "font-weight") ?? Number.NaN);
    return Number.isFinite(value) ? value : undefined;
  };
  for (const match of svg.matchAll(/<(\/?)(\w+)([^>]*?)(\/?)>/g)) {
    const [, closing, tag, own = ""] = match;
    if (tag === "g") {
      if (closing) {
        stack.pop();
        continue;
      }
      const outer = stack.at(-1);
      const clip = /url\(#([^)]+)\)/.exec(attribute(own, "clip-path") ?? "")?.[1];
      stack.push({
        plot: (clip === undefined ? undefined : clips.get(clip)) ?? outer?.plot,
        fill: attribute(own, "fill") ?? outer?.fill,
        anchor: attribute(own, "text-anchor") ?? outer?.anchor,
        halo: attribute(own, "paint-order") === "stroke" || (outer?.halo ?? false),
        axis: attribute(own, "font-variant") === "tabular-nums" || (outer?.axis ?? false),
        size: sizeOf(own) ?? outer?.size,
        weight: weightOf(own) ?? outer?.weight,
      });
      if (match[4]) stack.pop();
      continue;
    }
    if (closing) continue;
    const group = stack.at(-1);
    const plot = group?.plot;
    if (tag === "text") {
      const from = (match.index ?? 0) + match[0].length;
      const inner = svg.slice(from, svg.indexOf("</text>", from));
      // One of several lines is written a line to a span.
      const lines = [...inner.matchAll(/<tspan[^>]*>([^<]*)</g)].map((line) => line[1] ?? "");
      const text = decoded(lines.length > 0 ? lines.join("\n") : inner);
      const x = number(own, "x");
      const y = number(own, "y");
      const anchor = attribute(own, "text-anchor") ?? group?.anchor ?? "start";
      read.writings.push({
        text,
        x,
        y,
        anchor,
        plot,
        halo: attribute(own, "paint-order") === "stroke" || (group?.halo ?? false),
        axis: group?.axis ?? false,
        own: attribute(own, "fill") !== undefined,
        size: sizeOf(own) ?? group?.size ?? 12,
        weight: weightOf(own) ?? group?.weight ?? 400,
        turned: attribute(own, "transform")?.startsWith("rotate") ?? false,
        muted: quiet !== undefined && (attribute(own, "fill") ?? group?.fill ?? quiet) === quiet,
      });
      if (plot === undefined) read.labels.push({ text, x, y, anchor });
      continue;
    }
    const gradient = /^url\(#([^)]+)\)$/.exec(attribute(own, "fill") ?? "")?.[1];
    if (tag === "rect" && gradient !== undefined && gradients.has(gradient)) {
      const x = number(own, "x");
      const y = number(own, "y");
      ramps.push({ x0: x, y0: y, x1: x + number(own, "width"), y1: y + number(own, "height") });
      rampStops.push(gradients.get(gradient) ?? []);
      continue;
    }
    if (tag === "rect" && plot === undefined) {
      const size = number(own, "width");
      if (size > 0 && size <= 16 && Math.abs(number(own, "height") - size) < 0.01) {
        swatches.push({
          x: number(own, "x"),
          y: number(own, "y"),
          size,
          fill: attribute(own, "fill") ?? group?.fill ?? "black",
        });
      }
      continue;
    }
    if (plot === undefined) continue;
    const fill = attribute(own, "fill") ?? group?.fill ?? "black";
    if (tag === "circle") {
      const dot = { x: number(own, "cx"), y: number(own, "cy"), r: number(own, "r"), fill, plot };
      read.dots.push(dot);
      read.glyphs.push({ ...dot, symbol: "circle" });
    } else if (tag === "image") {
      read.images++;
    } else if (tag === "rect") {
      const x = number(own, "x");
      const y = number(own, "y");
      read.boxes.push({
        x0: x,
        y0: y,
        x1: x + number(own, "width"),
        y1: y + number(own, "height"),
        fill,
        opacity: opacityOf(own),
        plot,
      });
    } else if (tag === "path") {
      const d = attribute(own, "d") ?? "";
      const stroke = attribute(own, "stroke");
      // Whole circles of the path: a ring's hole is a smaller one about the
      // same center, wound the other way.
      const circles: { cx: number; cy: number; r: number; sweep: boolean }[] = [];
      for (const subpath of subpaths(d)) {
        if (fill !== "none") {
          const glyph = glyphOf(subpath);
          if (glyph !== undefined) read.glyphs.push({ ...glyph, fill, plot });
        }
        if (fill === "none") {
          if (stroke !== undefined && stroke !== "none" && !subpath.arc) {
            read.runs.push({ points: subpath.points, stroke, plot });
          }
        } else if (subpath.arc) {
          const sector = sectorOf(subpath);
          const sweep = subpath.arcs[0]?.sweep ?? true;
          const whole = sector !== undefined && sector.to - sector.from >= 359.9;
          const hole =
            whole &&
            circles.some(
              (circle) =>
                circle.sweep !== sweep &&
                circle.r > sector.r &&
                Math.abs(circle.cx - sector.cx) <= SKEW &&
                Math.abs(circle.cy - sector.cy) <= SKEW,
            );
          if (sector && whole) circles.push({ cx: sector.cx, cy: sector.cy, r: sector.r, sweep });
          if (sector && !hole) read.sectors.push({ ...sector, fill, plot });
        } else if (subpath.level && (subpath.curved || corners(subpath.points) <= 4)) {
          const xs = subpath.points.map(([x]) => x);
          const ys = subpath.points.map(([, y]) => y);
          read.boxes.push({
            x0: Math.min(...xs),
            y0: Math.min(...ys),
            x1: Math.max(...xs),
            y1: Math.max(...ys),
            fill,
            opacity: opacityOf(own),
            plot,
          });
        } else {
          read.polygons.push({ points: subpath.points, fill, plot });
        }
      }
    }
  }
  // A ramp's ends: the texts beside it on its line, or above and below it.
  ramps.forEach((box, index) => {
    const across = box.x1 - box.x0 >= box.y1 - box.y0;
    const middle = across ? (box.y0 + box.y1) / 2 : (box.x0 + box.x1) / 2;
    const near = read.labels.filter((label) =>
      across ? Math.abs(label.y - middle) <= 8 : Math.abs(label.x - middle) <= 40,
    );
    const before = near
      .filter((label) => (across ? label.x <= box.x0 : label.y >= box.y1))
      .sort((a, b) => (across ? b.x - a.x : a.y - b.y))[0];
    const after = near
      .filter((label) => (across ? label.x >= box.x1 : label.y <= box.y0))
      .sort((a, b) => (across ? a.x - b.x : b.y - a.y))[0];
    read.ramps.push({
      stops: rampStops[index] ?? [],
      box,
      low: before?.text,
      high: after?.text,
    });
  });
  // Each swatch's text is the nearest after it on its line.
  for (const swatch of swatches) {
    const middle = swatch.y + swatch.size / 2;
    const text = read.labels
      .filter((label) => label.x > swatch.x && Math.abs(label.y - middle) <= swatch.size)
      .sort((a, b) => a.x - b.x)[0];
    if (text !== undefined) {
      read.legend.push({ fill: swatch.fill, text: text.text, x: text.x, y: text.y });
    }
  }
  return read;
}

/** A subpath: its points (ends of segments, not curves' control points), and what it is made of. */
interface Subpath {
  points: [number, number][];
  /** Whether every straight side is level or upright. */
  level: boolean;
  /** Whether a curve is among its sides: a rounded corner. */
  curved: boolean;
  arc: boolean;
  /** The arcs' radii and ends, for slices. */
  arcs: {
    r: number;
    large: boolean;
    sweep: boolean;
    from: [number, number];
    to: [number, number];
  }[];
}

/** The subpaths of a path's data, with absolute points. */
function subpaths(d: string): Subpath[] {
  const out: Subpath[] = [];
  const tokens = d.match(/[MLHVCSQTAZmlhvcsqtaz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const isCommand = (token: string | undefined) => token !== undefined && /^[A-Za-z]$/.test(token);
  let at: [number, number] = [0, 0];
  let current: Subpath | undefined;
  let command = "";
  let index = 0;
  const next = (): number => {
    const token = tokens[index++];
    return token === undefined || isCommand(token) ? Number.NaN : Number(token);
  };
  const isNumber = () => index < tokens.length && !isCommand(tokens[index]);
  const lineTo = (point: [number, number]) => {
    if (!current) return;
    const [x, y] = at;
    if (Math.abs(point[0] - x) > SKEW && Math.abs(point[1] - y) > SKEW) current.level = false;
    current.points.push(point);
    at = point;
  };
  while (index < tokens.length) {
    const token = tokens[index];
    if (token !== undefined && isCommand(token)) {
      command = token;
      index++;
      if (command === "Z" || command === "z") {
        if (current?.points[0]) {
          const first = current.points[0];
          if (Math.abs(first[0] - at[0]) > SKEW && Math.abs(first[1] - at[1]) > SKEW)
            current.level = false;
          at = first;
        }
        continue;
      }
    }
    if (!isNumber()) {
      index++;
      continue;
    }
    const relative = command === command.toLowerCase();
    const base: [number, number] = relative ? at : [0, 0];
    switch (command.toUpperCase()) {
      case "M": {
        const point: [number, number] = [base[0] + next(), base[1] + next()];
        current = { points: [point], level: true, curved: false, arc: false, arcs: [] };
        out.push(current);
        at = point;
        // Pairs after a move are lines.
        command = relative ? "l" : "L";
        break;
      }
      case "L":
        lineTo([base[0] + next(), base[1] + next()]);
        break;
      case "H":
        lineTo([(relative ? at[0] : 0) + next(), at[1]]);
        break;
      case "V":
        lineTo([at[0], (relative ? at[1] : 0) + next()]);
        break;
      case "C": {
        next();
        next();
        next();
        next();
        const point: [number, number] = [base[0] + next(), base[1] + next()];
        if (current) {
          current.curved = true;
          current.points.push(point);
        }
        at = point;
        break;
      }
      case "S":
      case "Q": {
        next();
        next();
        const point: [number, number] = [base[0] + next(), base[1] + next()];
        if (current) {
          current.curved = true;
          current.points.push(point);
        }
        at = point;
        break;
      }
      case "A": {
        const r = next();
        next();
        next();
        const large = next() === 1;
        const sweep = next() === 1;
        const point: [number, number] = [base[0] + next(), base[1] + next()];
        if (current) {
          current.arc = true;
          current.arcs.push({ r, large, sweep, from: at, to: point });
          current.points.push(point);
        }
        at = point;
        break;
      }
      default:
        next();
    }
  }
  return out;
}

/**
 * The bars with a head at their right end a drawing holds: an outline of
 * five corners, level at its top and foot and upright at its left, read as
 * the box it goes to the tip of.
 */
export function headedBars(read: DrawingRead): Box[] {
  return read.polygons.flatMap(({ points, fill, plot }) => {
    const corners = points.filter(
      ([x, y], index) => !points.slice(0, index).some(([a, b]) => a === x && b === y),
    );
    const xs = corners.map(([x]) => x);
    const ys = corners.map(([, y]) => y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const tips = corners.filter(([x]) => x === x1);
    const square = corners.filter(([x, y]) => x === x0 && (y === y0 || y === y1));
    const pointed = tips.length === 1 && Math.abs((tips[0]?.[1] ?? 0) - (y0 + y1) / 2) <= ROUNDING;
    return corners.length === 5 && square.length === 2 && pointed
      ? [{ x0, x1, y0, y1, fill, opacity: 1, plot }]
      : [];
  });
}

/** The largest a point's symbol is drawn, in pixels across: bigger shapes are no point. */
const LARGEST_GLYPH = 48;

/**
 * A closed subpath read as a point's symbol: two half circles of one
 * radius are a circle; an outline of straight sides is named by its
 * corners (Herceg's shapes: a square or a diamond of four, a triangle
 * pointing up or down of three, a wye of nine, a star of ten, a cross or
 * an x of twelve); undefined for a shape too large to be a point.
 */
function glyphOf(subpath: Subpath): Omit<Glyph, "fill" | "plot"> | undefined {
  const xs = subpath.points.map(([x]) => x);
  const ys = subpath.points.map(([, y]) => y);
  const width = Math.max(...xs) - Math.min(...xs);
  const height = Math.max(...ys) - Math.min(...ys);
  if (subpath.arc) {
    const [first, second] = subpath.arcs;
    if (
      subpath.arcs.length !== 2 ||
      first === undefined ||
      second === undefined ||
      Math.abs(first.r - second.r) > 0.01 ||
      Math.abs(first.from[0] - second.to[0]) > SKEW ||
      Math.abs(first.from[1] - second.to[1]) > SKEW
    ) {
      return undefined;
    }
    if (first.r * 2 > LARGEST_GLYPH) return undefined;
    return {
      x: (first.from[0] + first.to[0]) / 2,
      y: (first.from[1] + first.to[1]) / 2,
      r: first.r,
      symbol: "circle",
    };
  }
  if (subpath.curved || !(width > 0 && height > 0)) return undefined;
  if (width > LARGEST_GLYPH || height > LARGEST_GLYPH) return undefined;
  const points = cornersOf(subpath.points);
  const x = points.reduce((sum, [at]) => sum + at, 0) / points.length;
  const y = points.reduce((sum, [, at]) => sum + at, 0) / points.length;
  const r = Math.max(width, height) / 2;
  const symbol = (): Glyph["symbol"] => {
    switch (points.length) {
      case 3: {
        // The apex is the corner alone at its height: above for a triangle, below pointing down.
        const top = Math.min(...ys);
        const atTop = points.filter(([, at]) => Math.abs(at - top) <= SKEW).length;
        return atTop === 1 ? "triangle" : "triangle-down";
      }
      case 4:
        if (subpath.level) return Math.abs(width - height) <= 2 * SKEW ? "square" : undefined;
        return "diamond";
      case 9:
        return "wye";
      case 10:
        return "star";
      case 12:
        return subpath.level ? "cross" : "x";
      default:
        return undefined;
    }
  };
  return { x, y, r, symbol: symbol() };
}

/** The corners of a closed outline: its points less repeats and the point it closes on. */
function cornersOf(points: readonly [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const point of points) {
    const last = out.at(-1);
    if (last && Math.abs(point[0] - last[0]) <= SKEW && Math.abs(point[1] - last[1]) <= SKEW) {
      continue;
    }
    out.push(point);
  }
  const first = out[0];
  const last = out.at(-1);
  if (
    out.length > 1 &&
    first &&
    last &&
    Math.abs(first[0] - last[0]) <= SKEW &&
    Math.abs(first[1] - last[1]) <= SKEW
  ) {
    out.pop();
  }
  return out;
}

/**
 * A slice's angles from its outer arc (the arc of the largest radius),
 * its center found as SVG finds an arc's (the specification's "Elliptical
 * arc implementation notes", for a circle): clockwise from the top.
 */
function sectorOf(
  subpath: Subpath,
): { from: number; to: number; r: number; cx: number; cy: number } | undefined {
  const outer = subpath.arcs.reduce<Subpath["arcs"][number] | undefined>(
    (best, arc) => (best === undefined || arc.r > best.r ? arc : best),
    undefined,
  );
  if (!outer) return undefined;
  const [x1, y1] = outer.from;
  const [x2, y2] = outer.to;
  const hx = (x1 - x2) / 2;
  const hy = (y1 - y2) / 2;
  const chord = hx * hx + hy * hy;
  if (chord === 0) return undefined;
  const sign = outer.large !== outer.sweep ? 1 : -1;
  const coefficient = sign * Math.sqrt(Math.max(0, (outer.r * outer.r - chord) / chord));
  const cx = coefficient * hy + (x1 + x2) / 2;
  const cy = -coefficient * hx + (y1 + y2) / 2;
  const angle = ([x, y]: [number, number]) =>
    ((Math.atan2(x - cx, cy - y) * 180) / Math.PI + 360) % 360;
  // A slice past half the circle is drawn as several arcs of its radius,
  // one after another: it spans from the first's start to the last's end.
  const arcs = subpath.arcs.filter((arc) => Math.abs(arc.r - outer.r) < 0.01);
  const first = arcs[0] ?? outer;
  const last = arcs.at(-1) ?? outer;
  // A sweep runs clockwise on screen; otherwise the slice runs from its end.
  const [start, end] = outer.sweep ? [first.from, last.to] : [last.to, first.from];
  const from = angle(start);
  let to = angle(end);
  if (to <= from) to += 360;
  return { from, to, r: outer.r, cx, cy };
}

/**
 * The corners of a straight-sided outline: its points, less those that
 * repeat the one before. A box has four; an area whose edges happen to be
 * level, such as one of equal values or of steps, has more.
 */
function corners(points: readonly [number, number][]): number {
  let count = 0;
  let last: [number, number] | undefined;
  for (const point of points) {
    if (
      last === undefined ||
      Math.abs(point[0] - last[0]) > SKEW ||
      Math.abs(point[1] - last[1]) > SKEW
    ) {
      count++;
    }
    last = point;
  }
  const first = points[0];
  if (
    count > 1 &&
    first &&
    last &&
    Math.abs(first[0] - last[0]) <= SKEW &&
    Math.abs(first[1] - last[1]) <= SKEW
  ) {
    count--;
  }
  return count;
}

/** The overlap of two rectangles, in square pixels. */
export function overlap(a: Rect, b: Rect): number {
  const width = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const height = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * How deep two rectangles overlap: the shorter side of what they share,
 * in pixels, 0 where they do not meet.
 */
export function overlapDepth(a: Rect, b: Rect): number {
  const width = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const height = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return width > 0 && height > 0 ? Math.min(width, height) : 0;
}

/** Pixels Herceg's rounding may move an edge by. */
export const ROUNDING = 0.5;

/** The precision Herceg writes coordinates to, in pixels. */
export const PRECISION = 0.1;

/** How far a rectangle passes its plot's edges, in pixels: 0 inside, rounding aside. */
export function beyond(rect: Rect, plot: Rect): number {
  const past = Math.max(plot.x0 - rect.x0, plot.y0 - rect.y0, rect.x1 - plot.x1, rect.y1 - plot.y1);
  return past > ROUNDING ? past : 0;
}

/**
 * A number as an axis writes it ("1.5M", "$20K", "−3", "45%", "1,200"),
 * or undefined for text that is not one (a name, a date).
 */
export function tickValue(text: string): number | undefined {
  const plain = text
    .replaceAll("\u2212", "-")
    .replaceAll(",", "")
    .replace(/[$€£¥\s]/g, "");
  const match = /^(-?\d+(?:\.\d+)?)([KMBT%]?)$/.exec(plain);
  if (!match) return undefined;
  const scale = { "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12, "%": 0.01 }[match[2] ?? ""] ?? 1;
  return Number(match[1]) * scale;
}

/** A number counts axes on the right from the plot out, starting at zero. */
export type AxisSide = "x" | "left" | "right" | number;

/** Where a mark's value axis stands, from the order declared in the drawing. */
export function valueSide(axis: unknown, options: import("herceg").ChartConfig): AxisSide {
  if (typeof axis !== "string" || axis === "left") return "left";
  if (axis === "right") return "right";
  return (options.yAxes?.findIndex((each) => each.name === axis) ?? -1) + (options.yRight ? 1 : 0);
}

/** Right axes run outwards. A title with no ticks (no data) still takes its place. */
function rightColumns(read: DrawingRead, plot: Rect) {
  const columns = [
    ...new Set(
      read.labels
        .filter(
          (label) =>
            label.anchor === "start" && label.x >= plot.x1 && tickValue(label.text) !== undefined,
        )
        .map((label) => label.x),
    ),
  ].sort((a, b) => a - b);
  const titles = read.writings
    .filter((word) => word.turned && word.x > plot.x1)
    .sort((a, b) => a.x - b.x);
  for (const [i, title] of titles.entries()) {
    if ((columns[i] ?? Infinity) > title.x) columns.splice(i, 0, Number.NaN);
  }
  return columns;
}

/** The numeric ticks of a value axis: their values and where they stand, in pixels along it. */
export function valueTicks(read: DrawingRead, side: AxisSide): { value: number; at: number }[] {
  const plot = read.plots[0];
  if (!plot) return [];
  const right = side === "right" || typeof side === "number";
  const column = right ? rightColumns(read, plot)[side === "right" ? 0 : side] : undefined;
  return read.labels.flatMap((label) => {
    const value = tickValue(label.text);
    if (value === undefined) return [];
    if (side === "left" && label.anchor === "end" && label.x <= plot.x0) {
      return [{ value, at: label.y }];
    }
    if (right && label.anchor === "start" && label.x === column) {
      return [{ value, at: label.y }];
    }
    if (side === "x" && label.anchor === "middle" && label.y >= plot.y1) {
      return [{ value, at: label.x }];
    }
    return [];
  });
}

/**
 * A value axis read from its ticks: the value at a pixel along it, linear,
 * or logarithmic (`log`), or as the drawing's `hidden` reads it where the
 * axis is hidden. Undefined where fewer than two ticks say.
 */
export function axisMap(
  read: DrawingRead,
  side: AxisSide,
  log = false,
): ((pixel: number) => number) | undefined {
  const hidden = read.hidden?.(side, log);
  if (hidden !== undefined) return hidden;
  const ticks = valueTicks(read, side)
    .filter((tick) => !log || tick.value > 0)
    .sort((a, b) => a.at - b.at);
  const first = ticks[0];
  const last = ticks.at(-1);
  if (!first || !last || first.at === last.at) return undefined;
  const of = (value: number) => (log ? Math.log10(value) : value);
  const slope = (of(last.value) - of(first.value)) / (last.at - first.at);
  return (pixel) => {
    const value = of(first.value) + (pixel - first.at) * slope;
    return log ? 10 ** value : value;
  };
}
