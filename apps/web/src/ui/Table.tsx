import "./Table.css";
import { ArrowDown, ArrowUp, ArrowUpDown, Ellipsis } from "lucide-react";
import type { ReactNode } from "react";
import { t } from "../i18n/index.ts";
import { IconButton } from "./IconButton.tsx";
import { ContextMenu, Menu, type MenuEntry } from "./Menu.tsx";

export interface TableColumn<Row> {
  key: string;
  header: string;
  cell: (row: Row) => ReactNode;
  /** Whether the header sorts by this column. */
  sortable?: boolean;
  /** `end` for numbers, which line up on the right with tabular figures. */
  align?: "start" | "end";
  /** CSS width. */
  width?: string;
  /** The row's header cell: the column that names the row. One per table. */
  rowHeader?: boolean;
  /** Keeps the header for assistive technology only (a column of buttons that say what they do). */
  hideHeader?: boolean;
  /** Leaves the column out on phones, where there is room for the essentials only. */
  hideOnPhone?: boolean;
}

export interface TableSort {
  key: string;
  direction: "ascending" | "descending";
}

export interface TableProps<Row> {
  /** Names the table for assistive technology. */
  caption: string;
  columns: readonly TableColumn<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** How a row is named in its actions' labels: "Actions for Sales". */
  rowLabel: (row: Row) => string;
  sort?: TableSort | null;
  onSortChange?: (sort: TableSort) => void;
  /** A row's actions, in a menu at its end and on right-click. */
  rowActions?: (row: Row) => readonly MenuEntry[];
  /** `comfortable` for lists whose rows have a second line (a description). */
  density?: "default" | "comfortable";
}

/**
 * A list of things in rows: collections' items, people, data sources. Not
 * for query results, which Herceg draws. Headers sort, and each row's
 * actions are in a menu at its end.
 */
export function Table<Row>({
  caption,
  columns,
  rows,
  rowKey,
  rowLabel,
  sort,
  onSortChange,
  rowActions,
  density = "default",
}: TableProps<Row>) {
  return (
    <div className="ui-table-wrap">
      <table className="ui-table" data-density={density}>
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => {
              const active = sort?.key === column.key;
              return (
                <th
                  key={column.key}
                  scope="col"
                  data-align={column.align}
                  data-hide={column.hideOnPhone ? "phone" : undefined}
                  style={column.width ? { width: column.width } : undefined}
                  aria-sort={active ? sort.direction : column.sortable ? "none" : undefined}
                >
                  {column.sortable && onSortChange ? (
                    <button
                      type="button"
                      className="ui-table__sort"
                      data-active={active ? "" : undefined}
                      onClick={() =>
                        onSortChange({
                          key: column.key,
                          direction:
                            active && sort.direction === "ascending" ? "descending" : "ascending",
                        })
                      }
                    >
                      {column.header}
                      {active ? (
                        sort.direction === "ascending" ? (
                          <ArrowUp aria-hidden />
                        ) : (
                          <ArrowDown aria-hidden />
                        )
                      ) : (
                        <ArrowUpDown aria-hidden />
                      )}
                    </button>
                  ) : column.hideHeader ? (
                    <span className="visually-hidden">{column.header}</span>
                  ) : (
                    column.header
                  )}
                </th>
              );
            })}
            {rowActions ? (
              <th className="ui-table__actions" scope="col">
                <span className="visually-hidden">{t("Actions")}</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const key = rowKey(row);
            const entries = rowActions?.(row) ?? [];
            const cells = (
              <tr key={key}>
                {columns.map((column) =>
                  column.rowHeader ? (
                    <th
                      key={column.key}
                      scope="row"
                      data-align={column.align}
                      data-hide={column.hideOnPhone ? "phone" : undefined}
                    >
                      {column.cell(row)}
                    </th>
                  ) : (
                    <td
                      key={column.key}
                      data-align={column.align}
                      data-hide={column.hideOnPhone ? "phone" : undefined}
                    >
                      {column.cell(row)}
                    </td>
                  ),
                )}
                {rowActions ? (
                  <td className="ui-table__actions">
                    {entries.length > 0 ? (
                      <Menu
                        align="end"
                        entries={entries}
                        trigger={
                          <IconButton
                            size="compact"
                            label={t("Actions for {name}", { name: rowLabel(row) })}
                            icon={<Ellipsis />}
                          />
                        }
                      />
                    ) : null}
                  </td>
                ) : null}
              </tr>
            );
            return entries.length > 0 ? (
              <ContextMenu key={key} entries={entries}>
                {cells}
              </ContextMenu>
            ) : (
              cells
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
