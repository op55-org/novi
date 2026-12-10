import { valueAt } from "@novi/core";
import {
  type CommonSettings,
  distinct,
  type ElementInput,
  type ElementRenderer,
  family,
  fit,
  IssueList,
  isNumber,
  misfit,
  readCommon,
  rowsMeeting,
  SettingsReader,
  shapeOf,
  shopExample,
  titleSection,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "@novi/viz";

/**
 * An example of a visualization added from outside `@novi/viz`, for the
 * developer gallery: a ranked list of bars that draws itself in plain DOM
 * (no Herceg), registered into a registry of its own. docs/extending.md
 * walks through the same parts.
 */

interface RankedSettings extends CommonSettings {
  label: string | null;
  value: string | null;
  order: "descending" | "ascending";
  /** Rows shown at most; the rest are counted on one line. */
  limit: number;
}

interface Row {
  label: string;
  value: number;
}

/**
 * The rows to draw: each name and its number, in order, the ones past the
 * limit left out. A row without a finite number is left out too, and
 * counted by `build`.
 */
function rows({ result, settings }: ElementInput<RankedSettings>): { shown: Row[]; left: number } {
  const column = (name: string | null) =>
    result.data[result.columns.findIndex((candidate) => candidate.name === name)];
  const labels = column(settings.label);
  const values = column(settings.value);
  if (labels === undefined || values === undefined) return { shown: [], left: 0 };
  const all: Row[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueAt(values, row);
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    all.push({ label: String(valueAt(labels, row) ?? "–"), value });
  }
  const sign = settings.order === "ascending" ? 1 : -1;
  all.sort((a, b) => sign * (a.value - b.value));
  return { shown: all.slice(0, settings.limit), left: Math.max(0, all.length - settings.limit) };
}

const renderer: ElementRenderer<RankedSettings> = {
  mount(element: HTMLElement, first) {
    const list = document.createElement("ol");
    Object.assign(list.style, {
      listStyle: "none",
      margin: "0",
      padding: "4px 0",
      display: "grid",
      gap: "6px",
      height: "100%",
      overflow: "auto",
      boxSizing: "border-box",
    });
    element.append(list);

    const draw = (input: ElementInput<RankedSettings>) => {
      const { shown, left } = rows(input);
      const largest = Math.max(0, ...shown.map((row) => Math.abs(row.value)));
      const number = new Intl.NumberFormat(input.locale, { maximumFractionDigits: 0 });
      const narrow = input.width < 320;
      const items = shown.map((row, index) => {
        const item = document.createElement("li");
        const report = input.onClick;
        const part = document.createElement(report ? "button" : "div");
        if (part instanceof HTMLButtonElement) part.type = "button";
        Object.assign(part.style, {
          display: "grid",
          gridTemplateColumns: narrow ? "1fr auto" : "minmax(0, 10em) 1fr auto",
          alignItems: "center",
          gap: "8px",
          width: "100%",
          padding: "2px 4px",
          border: "0",
          borderRadius: "4px",
          background: "none",
          color: input.colors.text,
          font: `14px ${input.colors.font}`,
          textAlign: "start",
          cursor: report ? "pointer" : "default",
        });
        const name = document.createElement("span");
        name.textContent = row.label;
        Object.assign(name.style, {
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        });
        const bar = document.createElement("span");
        Object.assign(bar.style, {
          display: narrow ? "none" : "block",
          height: "12px",
          width: `${largest > 0 ? (Math.abs(row.value) / largest) * 100 : 0}%`,
          minWidth: "2px",
          borderRadius: "2px",
          background:
            input.colors.series[index % input.colors.series.length] ?? input.colors.accent,
        });
        const value = document.createElement("span");
        value.textContent = number.format(row.value);
        Object.assign(value.style, {
          color: input.colors.muted,
          fontVariantNumeric: "tabular-nums",
        });
        part.append(name, bar, value);
        if (report) {
          part.addEventListener("click", (event) => {
            const box = part.getBoundingClientRect();
            report({
              values: [
                { column: input.settings.label ?? "", value: row.label },
                { column: input.settings.value ?? "", value: row.value },
              ],
              at: { x: box.x, y: box.y, width: box.width, height: box.height },
              cause: event instanceof MouseEvent && event.detail === 0 ? "keyboard" : "pointer",
            });
          });
        }
        item.append(part);
        return item;
      });
      if (left > 0) {
        const more = document.createElement("li");
        more.textContent = `and ${number.format(left)} more`;
        Object.assign(more.style, {
          color: input.colors.faint,
          font: `13px ${input.colors.font}`,
          padding: "0 4px",
        });
        items.push(more);
      }
      list.replaceChildren(...items);
    };

    draw(first);
    return { update: draw, destroy: () => list.remove() };
  },
};

const implementation: VisualizationImplementation<RankedSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "label",
            label: "Names",
            accepts: { families: ["string"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "value",
            label: "Ranked by",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "order",
            label: "Order",
            options: [
              { value: "descending", label: "Most first" },
              { value: "ascending", label: "Least first" },
            ],
          },
          { kind: "number", key: "limit", label: "Rows at most", min: 1, max: 100 },
        ],
      },
      titleSection(),
    ],
  },
  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored);
    // The names to rank: the grouping with the most values (products, not their categories).
    const names = shapeOf(columns, stats)
      .names.filter((column) => family(column) === "string")
      .sort((a, b) => distinct(stats, b) - distinct(stats, a))[0];
    const number = columns.find((column) => column.role === "measure" && isNumber(column));
    const settings: RankedSettings = {
      ...readCommon(reader),
      label: reader.column(
        "label",
        (column) => family(column) === "string",
        () => names?.name ?? null,
      ),
      value: reader.column("value", isNumber, () => number?.name ?? null),
      order: reader.text("order", "descending") === "ascending" ? "ascending" : "descending",
      limit: Math.max(1, Math.round(reader.number("limit", 10) ?? 10)),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    // The rows `rows` leaves out for having no number, counted: the page says how many.
    const issues = new IssueList(input);
    const value = input.settings.value;
    if (value !== null) rowsMeeting(input.table, [{ column: value, need: "value" }], issues);
    return {
      kind: "element",
      renderer,
      truncated: input.result.truncated,
      issues: issues.issues,
    };
  },
};

/** The example's definition: what the picker reads, and its implementation when used. */
export const rankedList: VisualizationDefinition = {
  id: "example-ranked-list",
  name: "Ranked list",
  icon: [
    ["path", { d: "M4 6h16" }],
    ["path", { d: "M4 12h11" }],
    ["path", { d: "M4 18h6" }],
  ],
  group: { id: "examples", label: "Examples" },
  skeleton: "rows",
  suitability(columns, stats) {
    const shape = shapeOf(columns, stats);
    if (shape.names.length === 0 || shape.measures.length === 0) {
      return misfit("Needs a grouping of names and a number to rank them by.");
    }
    return fit(0.3);
  },
  load: async () => implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByProduct(), "Revenue by product"),
};
