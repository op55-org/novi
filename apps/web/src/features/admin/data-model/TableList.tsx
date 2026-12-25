import type { TableSummary } from "@novi/core";
import { databaseName } from "@novi/query";
import { useNavigate } from "@tanstack/react-router";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ListParts } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { IconButton, Link, LoadMore, listEnd, Skeleton, TextField } from "../../../ui/index.ts";
import { tableWords } from "../datasources/index.ts";
import { usePendingSaves } from "./saves.tsx";
import { rowEstimateText } from "./words.ts";

/**
 * The tables of a source, searched on the server and read a part at a
 * time, grouped by schema where the engine has schemas. Only the rows in
 * view are drawn, so thousands of tables scroll as fast as ten; the next
 * part is read as the end of what is read comes into view. The list is one
 * stop for Tab, always on a row in view; the arrow keys, Home, End, Page
 * Up, and Page Down move between the tables read so far from it.
 */

/** Pixels: each row has a fixed height, so a row's place is known without drawing it. */
const TABLE_ROW = 76;
const SCHEMA_ROW = 32;
/** Rows drawn beyond each edge of the view, so a fast scroll does not show gaps. */
const OVERSCAN = 6;
/** The height assumed before the list is measured (and where it cannot be, as in tests). */
const FALLBACK_HEIGHT = 720;

type Row =
  | { kind: "schema"; key: string; schema: string }
  | { kind: "table"; key: string; table: TableSummary };

const rowHeight = (row: Row) => (row.kind === "table" ? TABLE_ROW : SCHEMA_ROW);

export interface TableListProps {
  datasourceId: string;
  /** The only schemas the source reads; null for all of them. */
  schemas: readonly string[] | null;
  /** How many tables the source has, as the server counts them; undefined when it does not say. */
  tableCount: number | undefined;
  /** The tables read so far, for what is searched. */
  list: ListParts<TableSummary>;
  /** What is typed in the search, and whether a search is in force or on its way. */
  search: string;
  searching: boolean;
  onSearch: (text: string) => void;
  /** Whether to list tables under their schemas. */
  grouped: boolean;
  selectedId: string | undefined;
}

export function TableList({
  datasourceId,
  schemas,
  tableCount,
  list,
  search,
  searching,
  onSearch,
  grouped,
  selectedId,
}: TableListProps) {
  const navigate = useNavigate();
  const pending = usePendingSaves();
  const unsaved = useMemo(
    () => new Set(pending.filter((save) => save.status === "failed").map((save) => save.tableId)),
    [pending],
  );
  const tables = list.items;

  // The server lists them by schema, then name: a schema's tables come together.
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    let schema: string | undefined;
    for (const table of tables) {
      if (grouped && (table.schema ?? "") !== schema) {
        schema = table.schema ?? "";
        out.push({ kind: "schema", key: `schema:${schema}`, schema });
      }
      out.push({ kind: "table", key: table.id, table });
    }
    return out;
  }, [tables, grouped]);

  const offsets = useMemo(() => {
    const list = [0];
    for (const row of rows) list.push((list.at(-1) ?? 0) + rowHeight(row));
    return list;
  }, [rows]);
  const total = offsets.at(-1) ?? 0;

  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    setHeight(element.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(element.clientHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, [rows.length > 0]);

  const view = height > 0 ? height : FALLBACK_HEIGHT;
  const first = Math.max(0, firstAt(offsets, scrollTop) - OVERSCAN);
  const last = Math.min(rows.length, firstAt(offsets, scrollTop + view) + 1 + OVERSCAN);

  // The one table Tab stops at: the selected one, else the first.
  const tableIndexes = useMemo(
    () => rows.flatMap((row, index) => (row.kind === "table" ? [index] : [])),
    [rows],
  );
  const selectedIndex = rows.findIndex(
    (row) => row.kind === "table" && row.table.id === selectedId,
  );
  const [activeKey, setActive] = useState<string>();
  const active = rows.findIndex((row) => row.key === activeKey);
  const preferred =
    active >= 0 && active < rows.length && rows[active]?.kind === "table"
      ? active
      : selectedIndex >= 0
        ? selectedIndex
        : (tableIndexes[0] ?? -1);
  // Only drawn rows can take focus: when the one Tab would stop at is
  // scrolled out of view, the first table in view takes its place.
  const inViewFirst = firstAt(offsets, scrollTop);
  const inViewLast = firstAt(offsets, scrollTop + view);
  const inView = (index: number) => index >= inViewFirst && index <= inViewLast;
  const current = inView(preferred)
    ? preferred
    : (tableIndexes.find((index) => inView(index)) ?? preferred);

  /** Scrolls so that a row is in view. */
  const reveal = (index: number) => {
    const element = scroller.current;
    const top = offsets[index];
    const bottom = offsets[index + 1];
    if (!element || top === undefined || bottom === undefined) return;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + view) element.scrollTop = bottom - view;
    setScrollTop(element.scrollTop);
  };

  // Bring the selected table into view when the list first shows it.
  const revealed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (selectedId === undefined || revealed.current === selectedId || selectedIndex < 0) return;
    revealed.current = selectedId;
    reveal(selectedIndex);
  }, [selectedId, selectedIndex]);

  // Focus follows the arrow keys once the row it moved to is drawn.
  const focusNext = useRef<number | null>(null);
  useEffect(() => {
    if (focusNext.current === null) return;
    const element = scroller.current?.querySelector<HTMLElement>(
      `[data-row="${focusNext.current}"]`,
    );
    if (element) {
      element.focus();
      focusNext.current = null;
    }
  });

  const moveTo = (index: number | undefined) => {
    if (index === undefined) return;
    setActive(rows[index]?.key);
    focusNext.current = index;
    reveal(index);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    const at = tableIndexes.indexOf(current);
    if (at < 0) return;
    const page = Math.max(1, Math.floor(view / TABLE_ROW) - 1);
    const target: Record<string, number | undefined> = {
      ArrowDown: tableIndexes[Math.min(at + 1, tableIndexes.length - 1)],
      ArrowUp: tableIndexes[Math.max(at - 1, 0)],
      Home: tableIndexes[0],
      End: tableIndexes.at(-1),
      PageDown: tableIndexes[Math.min(at + page, tableIndexes.length - 1)],
      PageUp: tableIndexes[Math.max(at - page, 0)],
    };
    if (!(event.key in target)) return;
    event.preventDefault();
    moveTo(target[event.key]);
  };

  const countText = searching
    ? list.isPending || list.firstError
      ? ""
      : list.boundary
        ? t("More than {count} tables match", { count: tables.length })
        : t("{count} tables match", { count: tables.length })
    : tableCount === undefined
      ? ""
      : tableWords(tableCount, schemas);
  // How many there are, where all are read; unknown (-1) while more remain.
  const setSize = list.boundary ? -1 : tableIndexes.length;

  return (
    <div className="dm-list">
      <div className="dm-list__search">
        <TextField
          className="ui-list-search"
          type="search"
          icon={<Search />}
          value={search}
          onChange={(event) => {
            onSearch(event.target.value);
            setActive(undefined);
            if (scroller.current) scroller.current.scrollTop = 0;
            setScrollTop(0);
          }}
          onKeyDown={(event) => {
            // From the search box, Down goes to the first table that matches.
            if (event.key === "ArrowDown" && tableIndexes.length > 0) {
              event.preventDefault();
              moveTo(tableIndexes[0]);
            } else if (event.key === "Enter") {
              const index = tableIndexes[0];
              const row = index === undefined ? undefined : rows[index];
              if (row?.kind === "table") {
                event.preventDefault();
                void navigate({
                  to: "/admin/data-model/$datasourceId/$tableId",
                  params: { datasourceId, tableId: row.table.id },
                });
              }
            }
          }}
          aria-label={t("Search tables")}
          placeholder={t("Search tables")}
          end={
            search ? (
              <IconButton
                size="compact"
                variant="quiet"
                label={t("Clear the search")}
                icon={<X />}
                onClick={() => onSearch("")}
              />
            ) : undefined
          }
        />
        <p className="dm-list__count" aria-live="polite">
          {countText}
        </p>
      </div>
      {list.isPending ? (
        <div className="dm-list__scroll" aria-hidden>
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} height={56} />
          ))}
        </div>
      ) : rows.length === 0 && list.firstError !== null ? (
        listEnd({ list, failure: t("Tables could not be listed.") })
      ) : rows.length === 0 ? (
        <p className="dm-list__none">
          {searching
            ? t("No table matches “{query}”.", { query: search.trim() })
            : t("Sync found no tables in this data source.")}
        </p>
      ) : (
        <div
          className="dm-list__scroll"
          ref={scroller}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <ul className="dm-list__rows" style={{ height: total }} aria-label={t("Tables")}>
            {rows.slice(first, last).map((row, offset) => {
              const index = first + offset;
              const style = { top: offsets[index], height: rowHeight(row) };
              if (row.kind === "schema") {
                return (
                  <li key={row.key} className="dm-list__schema" style={style} aria-hidden>
                    {row.schema === "" ? t("No schema") : row.schema}
                  </li>
                );
              }
              const table = row.table;
              const estimate = rowEstimateText(table.rowEstimate);
              const position = tableIndexes.indexOf(index);
              return (
                <li
                  key={row.key}
                  className="dm-list__row"
                  style={style}
                  aria-setsize={setSize}
                  aria-posinset={position + 1}
                >
                  <Link
                    to="/admin/data-model/$datasourceId/$tableId"
                    params={{ datasourceId, tableId: table.id }}
                    className="dm-table-link"
                    data-row={index}
                    quiet
                    tabIndex={index === current ? 0 : -1}
                    aria-current={table.id === selectedId ? "page" : undefined}
                    onFocus={() => setActive(row.key)}
                    onKeyDown={onKeyDown}
                    preload={false}
                  >
                    <span className="dm-table-link__name">
                      <span>{table.displayName}</span>
                      {table.keyIssues ? (
                        <span className="dm-unsaved-mark">
                          {t("Links to fix ({count})", {
                            count: table.keyIssues.fields.length + table.keyIssues.hidden,
                          })}
                        </span>
                      ) : null}
                      {table.unread ? (
                        <span className="dm-unsaved-mark">{t("Not read")}</span>
                      ) : null}
                      {table.visible ? null : <span className="dm-hidden-mark">{t("Hidden")}</span>}
                      {unsaved.has(table.id) ? (
                        <span className="dm-unsaved-mark">{t("Not saved")}</span>
                      ) : null}
                    </span>
                    <span className="dm-table-link__meta">
                      <code>{databaseName(table)}</code>
                      {estimate ? <span> · {estimate}</span> : null}
                    </span>
                    <span className="dm-table-link__description">{table.description ?? ""}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
          <LoadMore boundary={list.boundary} />
        </div>
      )}
    </div>
  );
}

/** The index of the row at a pixel offset: the last row starting at or above it. */
function firstAt(offsets: readonly number[], y: number): number {
  let low = 0;
  let high = offsets.length - 2;
  if (high < 0) return 0;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((offsets[middle] ?? 0) <= y) low = middle;
    else high = middle - 1;
  }
  return low;
}
