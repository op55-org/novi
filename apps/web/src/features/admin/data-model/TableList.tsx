import type { TableMetadata } from "@novi/core";
import { useNavigate } from "@tanstack/react-router";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { IconButton, Link, TextField } from "../../../ui/index.ts";
import { tableWords } from "../datasources/index.ts";
import { usePendingSaves } from "./saves.tsx";
import { databaseName, rowEstimateText } from "./words.ts";

/**
 * The tables of a source, searchable and grouped by schema where the
 * engine has schemas. Only the rows in view are drawn, so thousands of
 * tables scroll as fast as ten. The list is one stop for Tab, always on a
 * row in view; the arrow keys, Home, End, Page Up, and Page Down move
 * between tables from it.
 */

/** Pixels: each row has a fixed height, so a row's place is known without drawing it. */
const TABLE_ROW = 76;
const SCHEMA_ROW = 32;
/** Rows drawn beyond each edge of the view, so a fast scroll does not show gaps. */
const OVERSCAN = 6;
/** The height assumed before the list is measured (and where it cannot be, as in tests). */
const FALLBACK_HEIGHT = 720;

type Row =
  | { kind: "schema"; key: string; schema: string; count: number }
  | { kind: "table"; key: string; table: TableMetadata };

const rowHeight = (row: Row) => (row.kind === "table" ? TABLE_ROW : SCHEMA_ROW);

/** Whether a table matches what was typed: its names, its schema, or its description. */
function matches(table: TableMetadata, words: string[]): boolean {
  const text = [table.displayName, table.name, table.schema ?? "", table.description ?? ""]
    .join(" ")
    .toLocaleLowerCase();
  return words.every((word) => text.includes(word));
}

export interface TableListProps {
  datasourceId: string;
  /** The only schemas the source reads; null for all of them. */
  schemas: readonly string[] | null;
  tables: TableMetadata[];
  /** Whether to list tables under their schemas. */
  grouped: boolean;
  selectedId: string | undefined;
}

export function TableList({ datasourceId, schemas, tables, grouped, selectedId }: TableListProps) {
  const navigate = useNavigate();
  const pending = usePendingSaves();
  const unsaved = useMemo(
    () => new Set(pending.filter((save) => save.status === "failed").map((save) => save.tableId)),
    [pending],
  );
  const [query, setQuery] = useState("");
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(
    () => (words.length === 0 ? tables : tables.filter((table) => matches(table, words))),
    [tables, query],
  );

  const rows = useMemo<Row[]>(() => {
    if (!grouped) return shown.map((table) => ({ kind: "table", key: table.id, table }));
    const out: Row[] = [];
    const bySchema = new Map<string, TableMetadata[]>();
    for (const table of shown) {
      const schema = table.schema ?? "";
      const list = bySchema.get(schema) ?? [];
      list.push(table);
      bySchema.set(schema, list);
    }
    for (const [schema, list] of bySchema) {
      out.push({ kind: "schema", key: `schema:${schema}`, schema, count: list.length });
      for (const table of list) out.push({ kind: "table", key: table.id, table });
    }
    return out;
  }, [shown, grouped]);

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
  }, []);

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
  const [active, setActive] = useState<number>(-1);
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
    setActive(index);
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

  const countText =
    words.length === 0
      ? tableWords(tables.length, schemas)
      : t("{count} of {total} tables match", { count: shown.length, total: tables.length });

  return (
    <div className="dm-list">
      <div className="dm-list__search">
        <TextField
          type="search"
          icon={<Search />}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(-1);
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
            query ? (
              <IconButton
                size="compact"
                variant="quiet"
                label={t("Clear the search")}
                icon={<X />}
                onClick={() => setQuery("")}
              />
            ) : undefined
          }
        />
        <p className="dm-list__count" aria-live="polite">
          {countText}
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="dm-list__none">
          {words.length === 0
            ? t("Sync found no tables in this data source.")
            : t("No table matches “{query}”.", { query: query.trim() })}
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
                    <span>{t("{count} tables", { count: row.count })}</span>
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
                  aria-setsize={tableIndexes.length}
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
                    onFocus={() => setActive(index)}
                    onKeyDown={onKeyDown}
                    preload={false}
                  >
                    <span className="dm-table-link__name">
                      <span>{table.displayName}</span>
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
