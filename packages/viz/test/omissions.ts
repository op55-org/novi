import type { ResultSet } from "@novi/core";
import { type DrawnItem, type OmissionReport, renderToSVG, type UnlistedMark } from "herceg";
import type { ChartDrawing } from "../src/index.ts";
import { DRAWN_OTHERWISE } from "../src/issues.ts";
import { fieldOf, fieldsOf, specOf } from "./accounting.ts";
import { valueFields } from "./placed.ts";
import { specFields } from "./roles.ts";

/**
 * Herceg's own account of what it left out, against the drawing's. Herceg
 * counts, mark by mark, the rows it could not draw and why
 * (`renderToSVG(options, { report: true })`, its guide "What charts leave
 * out"); Novi counts in its issues the rows it does not draw. The two are
 * independent accounts of one thing: every omission Herceg reports of a
 * data mark is covered by the drawing's issues about that mark (by the
 * field Herceg blames, where it names one), or the chart handed Herceg a
 * row it did not count, whatever the pixels show.
 *
 * A mark Herceg reports `unreported` (one that summarizes rows, a tree, a
 * dial, a map's points, an annotation) promises nothing by an empty list:
 * its rows are held by the suite's own rules of what it draws
 * (`accounting.ts`) and by what it is handed, digit for digit
 * (`prepared.ts`).
 */

/**
 * What Herceg lists of the items an SVG drew (`report: "items"`, its guide
 * "What an SVG export drew"): each with its key, series, rows, and box,
 * and the marks it cannot list and why. Undefined where it refuses to
 * list a chart whole, past its budget of items or rows.
 */
export interface ItemList {
  items: readonly DrawnItem[];
  unlisted: readonly UnlistedMark[];
}

/**
 * A chart drawn as SVG at a size, with Herceg's report of what its marks
 * left out, its list of the items drawn, and, where Herceg writes them
 * for every mark of the chart, the tooltips of its bars, lines' points,
 * and points. Each tooltip rides on a hit target of its own (an unfilled
 * shape that takes the pointer); the SVG returned is the drawing without
 * them, the same as one drawn with no tooltips, so one drawing serves
 * every reading.
 */
export function reported(
  drawing: ChartDrawing,
  size: { width: number; height: number },
): {
  svg: string;
  report: OmissionReport | undefined;
  titles: string[] | undefined;
  listed: ItemList | undefined;
} {
  const options = { ...drawing.options, width: size.width, height: size.height };
  // Charts of these are drawn once with their titles; any other's titled
  // marks are drawn apart for them (`tooltipsOf`).
  const titled = drawing.options.marks.every((mark) => !UNTITLED.has(String(specOf(mark)?.type)));
  // Titles Herceg puts on the shapes it paints (a box plot's, a candle's)
  // are read, and the drawing is read again without them.
  let titles: string[] | undefined;
  if (titled)
    try {
      const { output, reports, items, unlisted } = renderToSVG(options, {
        report: "items",
        tooltip: "title",
      });
      titles = [...output.matchAll(/<title>([^<]*)<\/title>/g)].map((match) =>
        decoded(match[1] ?? ""),
      );
      const svg = output.replace(HIT_TARGET, "");
      if (!svg.includes("<title>")) {
        return { svg, report: reports[0], titles, listed: { items, unlisted } };
      }
    } catch {
      // Herceg writes tooltips as titles for charts of bars, lines, and
      // points only; any other chart is drawn without them.
    }
  try {
    const { output, reports, items, unlisted } = renderToSVG(options, { report: "items" });
    return { svg: output, report: reports[0], titles, listed: { items, unlisted } };
  } catch (error) {
    // Past its budget, Herceg refuses the list whole; the drawing is read without it.
    if (!(error instanceof Error) || !error.message.includes('"items" lists at most')) throw error;
    const { output, reports } = renderToSVG(options, { report: true });
    return { svg: output, report: reports[0], titles, listed: undefined };
  }
}

/**
 * The marks Herceg refuses titles for in SVG (its guide, "Export", Native
 * titles): a chart of any of them is drawn without; every other is drawn
 * once with its titles, its rules and text beside them with none.
 */
const UNTITLED = new Set(["geopoint", "geoshape"]);

/** A tooltip's hit target: an unfilled shape that takes the pointer and holds only its title. */
const HIT_TARGET = /<([a-z]+)\b[^>]*pointer-events="all"[^>]*><title>[^<]*<\/title><\/\1>/g;

/** Text of an SVG text node, its entities read back. */
export function decoded(text: string): string {
  return (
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
      .replaceAll("&amp;", "&")
  );
}

/** The ids of a chart's data marks Herceg reports as counting nothing they leave out. */
export function unreportedMarks(drawing: ChartDrawing, report: OmissionReport): string[] {
  return report.marks.flatMap((entry) => {
    const id = idOf(drawing, entry.mark);
    return entry.unreported && id !== undefined && drawing.marks[id] !== undefined ? [id] : [];
  });
}

/** A mark's id, from its report entry's id or index. */
function idOf(drawing: ChartDrawing, mark: string | number): string | undefined {
  if (typeof mark === "string") return mark;
  const spec = specOf(drawing.options.marks[mark]);
  return typeof spec?.id === "string" ? spec.id : undefined;
}

/**
 * Faults of what Herceg left out of a chart that its issues do not cover:
 * by mark, the rows Herceg leaves out for a field (a flow's or slice's
 * rows, as `sourceRows` counts them) against the rows the drawing's
 * issues about that field count, and in all against those its issues
 * count for the mark. An issue is about the marks reading its column, or
 * every mark where none reads it; rows cut off at a set end or gathered
 * into "Other" are drawn.
 */
export function omissionFaults(
  drawing: ChartDrawing,
  report: OmissionReport | undefined,
  result: ResultSet,
): string[] {
  if (report === undefined) return ["Herceg gave no report of what it left out"];
  const columns = new Set(result.columns.map((column) => column.name));
  const issues = (drawing.issues ?? []).filter((issue) => !DRAWN_OTHERWISE.has(issue.reason));
  const reads = new Map<string, Set<string>>();
  // The fields each mark measures: a value missing there is a gap, a bar not drawn, an empty cell.
  const measured = new Map<string, Set<string>>();
  for (const mark of drawing.options.marks) {
    const spec = specOf(mark);
    const id = typeof spec?.id === "string" ? spec.id : undefined;
    if (spec === undefined || id === undefined || drawing.marks[id] === undefined) continue;
    reads.set(id, new Set([...specFields(spec), ...fieldsOf(spec, "path")]));
    const along = ["bar", "line", "area"].includes(String(spec.type)) ? valueFields(spec) : [];
    const color = spec.type === "heatmap" ? fieldOf(spec, "color") : undefined;
    const spoke = spec.type === "radar" ? fieldOf(spec, "value") : undefined;
    measured.set(id, new Set([...along, ...[color, spoke].filter((field) => field !== undefined)]));
  }
  const faults: string[] = [];
  for (const entry of report.marks) {
    const id = idOf(drawing, entry.mark);
    if (id === undefined || entry.omissions.length === 0) continue;
    const own = reads.get(id);
    if (own === undefined) {
      // An annotation left out rows of a table: it stands for no row.
      continue;
    }
    const about = issues.filter(
      (issue) =>
        own.has(issue.column) || ![...reads.values()].some((fields) => fields.has(issue.column)),
    );
    const counted = (field?: string) =>
      about
        .filter((issue) => field === undefined || issue.column === field)
        .reduce((sum, issue) => sum + issue.rows, 0);
    const byField = new Map<string | undefined, number>();
    const gaps = new Map<string, number>();
    let whole = 0;
    for (const omission of entry.omissions) {
      const rows = omission.sourceRows ?? omission.count;
      // A missing measure drawn as a gap: Herceg counts it left out, and
      // says so in the chart's description ("Not drawn: 1 row missing …").
      if (
        omission.reason === "missing-value" &&
        omission.field !== undefined &&
        measured.get(id)?.has(omission.field) &&
        counted(omission.field) === 0
      ) {
        gaps.set(omission.field, (gaps.get(omission.field) ?? 0) + rows);
        continue;
      }
      // A field of the result Herceg blames is one an issue must name.
      const field =
        omission.field !== undefined && columns.has(omission.field) && omission.unit === "row"
          ? omission.field
          : undefined;
      byField.set(field, (byField.get(field) ?? 0) + rows);
      if (omission.unit === "row" || omission.unit === "flow" || omission.unit === "slice") {
        whole += rows;
      }
    }
    for (const [field, rows] of byField) {
      if (field === undefined) continue;
      if (rows > counted(field)) {
        const said = entry.omissions
          .filter((omission) => omission.field === field)
          .map((omission) => `${omission.count} ${omission.unit}s ${omission.reason}`)
          .join(", ");
        faults.push(
          `Herceg leaves ${rows} rows of ${id} out for their ${field} (${said}); its issues count ${counted(field)}`,
        );
      }
    }
    for (const [field, rows] of gaps) {
      faults.push(
        `Herceg says ${rows} rows of ${id} with no ${field} are not drawn, and its issues say nothing of them`,
      );
    }
    if (whole > counted()) {
      const said = entry.omissions
        .map((omission) => `${omission.count} ${omission.unit}s ${omission.reason}`)
        .join(", ");
      faults.push(
        `Herceg leaves ${whole} rows of ${id} out (${said}); its issues count ${counted()}`,
      );
    }
  }
  return faults;
}
