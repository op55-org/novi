import type { ViewReading } from "@novi/core";
import type { GridMessages } from "herceg/grid/remote";
import { dataAsOf, formatAsOf } from "../../../i18n/format.ts";
import { locale, t } from "../../../i18n/index.ts";

/**
 * Every word a table says of itself, in one place: the line under a
 * table that reads on, and the words Herceg's grids write (`gridMessages`)
 * for every table Novi draws, the bounded one, the one that reads on, and
 * the pivot. Each goes through `t`, keyed by its English text.
 */

/** What the line under a table that reads on says, part by part. */
export interface ReadingLine {
  /** How many rows the table shows, exactly or by estimate where it has one. */
  rows: string | null;
  /** What the rows are of: a synced source's copy, or when the table was opened on a database. */
  when: string | null;
}

/**
 * The line under a table that reads on. A live database is read over the
 * minutes the person scrolls, so the line says since when, never one
 * instant for every row; and where rows or totals came from the cache, when
 * the oldest of them was computed.
 */
export function readingLine(
  {
    reading,
    oldest,
    total,
    estimate,
  }: {
    reading: ViewReading | null;
    oldest: string | null;
    total: number | null;
    estimate: number | null;
  },
  timeZone: string,
): ReadingLine {
  let rows: string | null = null;
  if (total !== null) rows = t("{count} rows", { count: total });
  else if (estimate !== null) rows = aboutRows(estimate);
  let when: string | null = null;
  if (reading !== null) {
    const opened = formatAsOf(reading.startedAt, { timeZone });
    const computed = oldest === null ? opened : formatAsOf(oldest, { timeZone });
    if (reading.asOf !== undefined) when = dataAsOf({ asOf: reading.asOf, timeZone });
    else if (computed === opened) when = t("Opened {when}", { when: opened });
    else when = t("Opened {when}, computed since {computed}", { when: opened, computed });
  }
  return { rows, when };
}

const aboutRows = (count: number) => t("About {amount} rows", { amount: roughly(count) });

/** A count known only roughly, as a person reads one: "300 thousand". */
function roughly(count: number): string {
  return new Intl.NumberFormat(locale(), {
    notation: "compact",
    compactDisplay: "long",
    maximumSignificantDigits: 2,
  }).format(count);
}

/** Where a part of the table could not be read: why, in the server's words where it gave some. */
function failedText(reason: string): string {
  return reason === ""
    ? t("Some rows could not be read.")
    : t("Some rows could not be read. {reason}", { reason });
}

/** Where some of a pivot's cells could not be read: a row of it may have others that were. */
function cellsFailedText(reason: string): string {
  return reason === ""
    ? t("Some cells could not be read.")
    : t("Some cells could not be read. {reason}", { reason });
}

/** Where the totals row alone could not be read. */
function totalsFailedText(reason: string): string {
  return reason === ""
    ? t("The totals could not be read.")
    : t("The totals could not be read. {reason}", { reason });
}

/** Keys as a column's menu shows them: arrows as arrows. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

/**
 * The words Herceg's grids write themselves, in Novi's: every one of
 * them, so none is left in Herceg's English. A failure's sentence holds
 * its reason, in the server's words, which the notice under the rows says
 * beside Retry. A remote table gives its estimate for the description:
 * the grid's rows when grouped, otherwise the table's statistics. With
 * neither, a jump's reach alone says nothing about the number of rows.
 *
 * A failed or refused row says one word, "Unread": the notice beside it
 * says why, once.
 */
export function gridMessages({
  estimate,
}: {
  estimate?: () => number | null;
} = {}): Required<GridMessages> {
  return {
    instructions: ({ kind, grouped, copy }) => {
      const remote = kind === "remote" || kind === "remote pivot";
      const said: string[] = [];
      if (kind === "remote") said.push(t("Rows are read as they come into view."));
      if (kind === "remote pivot") {
        said.push(
          t("Rows are read as they come into view; each stands for the rows of its values."),
        );
      }
      said.push(t("Arrow keys, Page Up, Page Down, Home, and End move between cells."));
      if (kind === "remote pivot") {
        said.push(
          t(
            "Space selects a row's rows, Control A selects every row, and Escape clears the selection.",
          ),
        );
      } else if (remote) {
        said.push(
          t(
            "Space selects a row, Shift with arrow keys selects a range of rows already read, Control A selects every row, and Escape clears the selection.",
          ),
        );
      } else {
        said.push(
          t(
            "Space selects a row, Shift with arrow keys selects a range, and Control A selects every row.",
          ),
        );
      }
      said.push(
        t("Enter on a column heading sorts by it; Shift and Enter adds it to the sort."),
        t(
          "On a column heading, Shift with Left or Right Arrow moves the column, Alt with Left or Right Arrow resizes it, and Alt and Down Arrow opens its menu, which also pins, hides, and shows columns.",
        ),
      );
      if (grouped) {
        said.push(
          t(
            "Rows are grouped. Enter on a group expands or collapses it, and Space selects its rows. On a row's first cell, Right Arrow expands a group, Left Arrow collapses it, and Left Arrow on a collapsed group or a group's row goes to the group holding it.",
          ),
        );
      }
      if (copy)
        said.push(
          kind === "pivot" || kind === "remote pivot"
            ? t("Control C copies the focused cell.")
            : t("Control C copies the selected rows, or the focused cell."),
        );
      return said.join(" ");
    },
    total: t("Total"),
    missing: t("(empty)"),
    several: t("Several values"),
    week: (start) => t("Week of {start}", { start }),
    select: t("Select"),
    groupExpanded: (group) => t("{group} expanded", { group }),
    groupCollapsed: (group) => t("{group} collapsed", { group }),
    sorted: (keys) => {
      if (keys.length === 0) return t("Not sorted");
      const each = keys.map(({ column, order }) =>
        order === "ascending"
          ? t("{column}, ascending", { column })
          : t("{column}, descending", { column }),
      );
      return t("Sorted by {keys}", { keys: each.join(t(", then ")) });
    },
    selected: (count) => {
      if (count === null) return t("Matching rows selected");
      if (count === 0) return t("No rows selected");
      return t("{count} rows selected", { count });
    },
    groupSelection: (state) =>
      state === "all"
        ? t("All of its rows selected")
        : state === "some"
          ? t("Some of its rows selected")
          : t("None of its rows selected"),
    columnMenu: (column) => t("{column} column", { column }),
    moveLeft: t("Move left"),
    moveRight: t("Move right"),
    narrower: t("Narrower"),
    wider: t("Wider"),
    pinLeft: t("Pin to the left"),
    pinRight: t("Pin to the right"),
    unpin: t("Unpin"),
    hideColumn: t("Hide column"),
    columns: t("Columns"),
    shortcut: (keys) => keys.map((key) => KEY_NAMES[key] ?? key).join("+"),
    tooNarrowToPin: (column) => t("The table is too narrow to pin {column}", { column }),
    columnPinned: ({ column, side }) => {
      if (side === null) return t("{column} unpinned", { column });
      return side === "left"
        ? t("{column} pinned to the left", { column })
        : t("{column} pinned to the right", { column });
    },
    columnShown: ({ column, shown }) =>
      shown ? t("{column} shown", { column }) : t("{column} hidden", { column }),
    columnPlace: ({ column, index, count }) =>
      t("{column}, column {index} of {count}", { column, index, count }),
    columnWidth: ({ column, width }) => t("{column}, {width} pixels wide", { column, width }),
    copiedRows: (count) => t("Copied {count} rows", { count }),
    copiedCell: t("Copied cell"),
    copiedHeading: t("Copied column heading"),
    copyNothing: t("Nothing to copy"),
    copyNoRows: t("No selected rows in this view"),
    copyTooMany: t("Too many cells to copy; download the table instead"),
    copyNoText: t("The cell has no text to copy"),
    copyLoading: t("The cell is still being read"),
    copyFailed: t("The cell could not be read"),
    copyNotLoaded: t("The cell is not read"),
    copyPivotRows: t(
      "A pivot table's selected rows stand for rows it shows only as totals; copy a cell, or download the table",
    ),
    copyUnloaded: t("Some selected rows are not read yet; select fewer rows to copy them"),
    sparkline: ({ count, low, high, last }) =>
      low === high
        ? t("{count} values, all {value}", { count, value: low })
        : t("{count} values, {low} to {high}, last {last}", { count, low, high, last }),
    noValues: t("No values"),
    noValuesInRange: t("No values in this range"),
    interpolated: ({ from, to }) =>
      t("No values in this range; the line runs from {from} to {to}", { from, to }),
    notUpdating: ({ limit, budget }) => {
      switch (limit) {
        case "generatedColumns":
          return t(
            "This table stopped updating: it would have more than {budget} columns. Filter it, or pivot it by a column with fewer values.",
            { budget },
          );
        case "observedCombinations":
          return t(
            "This table stopped updating: its rows hold more than {budget} combinations of values. Filter it, or pivot it by fewer columns.",
            { budget },
          );
        case "ownedBytes":
          return t(
            "This table stopped updating: it would need more memory than a table may use. Filter it, or pivot it by fewer columns.",
          );
      }
    },
    loading: t("Loading…"),
    rowsFailed: t("Unread"),
    notLoaded: t("Unread"),
    tryAgain: t("Retry"),
    refresh: t("Refresh"),
    someRowsFailed: failedText,
    someCellsFailed: cellsFailedText,
    totalsFailed: totalsFailedText,
    rowsChanged: t("These rows are out of date."),
    queryRefused: failedText,
    estimate: ({ count, of }) => {
      if (of === "groups") return t("About {amount} groups", { amount: roughly(count) });
      const rows = estimate === undefined ? count : estimate();
      return rows === null ? "" : aboutRows(rows);
    },
    sourceSelects: t("This row is selected where it matches the selection"),
    tooManyExpanded: (most) => t("At most {most} groups can be expanded at once", { most }),
    selectLoading: t("Rows still being read cannot be selected"),
    selectUnkeyed: (source) => t("Rows of {source} cannot be selected one by one", { source }),
    selectGroupAlone: t("A range selects rows of one group; select a group by itself"),
    rangeOneGroup: t("A range selects rows of one group"),
    rangeLoaded: t("A range selects only rows already read; scroll through it first"),
    selectPivotRow: t("A pivot table's rows are selected one at a time; select a row by itself"),
    showingKeys: ({ shown, count, unit }) =>
      count === null
        ? t("Showing the first {shown} {unit} columns.", { shown, unit })
        : t("Showing {shown} of {count} {unit} columns.", { shown, count, unit }),
    totalsIncludeAll: (unit) => t("Totals include every {unit}.", { unit }),
  };
}
