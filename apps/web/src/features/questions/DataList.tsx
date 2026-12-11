import { metadataRoutes, type SourceQuestion, type TableSummary } from "@novi/core";
import { ChartColumnBig, Table2 } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type ListParts, useListsParts } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, LoadMore, Skeleton } from "../../ui/index.ts";
import { type Choice, type ChoiceGroup, ChoiceList } from "./sentence/ChoiceList.tsx";
import { useSavedQuestions, useSettled } from "./sources.ts";

/** Data a question can read: a table, or a saved question, of a data source. */
export type DataOption =
  | { kind: "table"; datasourceId: string; table: TableSummary }
  | { kind: "question"; datasourceId: string; question: SourceQuestion };

/** A data source whose data a list offers. */
export interface DataListSource {
  id: string;
  /** Its name, heading its tables where several sources are listed. */
  name: string;
}

/** A key for an option, for a choice's id. */
export const dataOptionId = (option: DataOption): string =>
  option.kind === "table"
    ? JSON.stringify([option.datasourceId, option.table.schema, option.table.name])
    : JSON.stringify([option.datasourceId, option.question.id]);

export interface DataListProps {
  /** The data sources whose data it lists, in order: their caller's choice. */
  sources: readonly DataListSource[];
  onChoose: (option: DataOption) => void;
  /** The option chosen now, marked in the list. */
  selected?: ((option: DataOption) => boolean) | undefined;
  /** Options listed first, as "Recently used". */
  leading?: readonly DataOption[] | undefined;
  /** Leaves out an option (the data a question already reads, say). */
  include?: ((option: DataOption) => boolean) | undefined;
  emptyText?: string | undefined;
  /**
   * Shown in the list's place when, with nothing typed, every list has been
   * read to its end and holds nothing: there is no data to offer at all.
   */
  empty?: ReactNode;
  /** Heads each source's tables with its name, even where one source is listed. */
  headed?: boolean | undefined;
  /**
   * The option whose choice is being made (its tables read first): it says
   * so, and no other choice is taken meanwhile.
   */
  working?: DataOption | undefined;
  className?: string | undefined;
}

/** How many tables a part of a source's list holds. */
const TABLES_PART = 50;

/**
 * The data a person may build a question on: each source's tables they
 * may build on, then the saved questions they may build on. What is typed
 * is searched on the server, and each list is read a part at a time: each
 * source's tables read on at the end of their own group, so a part never
 * arrives above the person's place but in the group they scrolled past.
 * A source that is slow or fails says so in its own group, and the others
 * are usable meanwhile. A question written in SQL whose columns are not
 * known yet is listed with what to do: run it first.
 */
export function DataList({
  sources,
  onChoose,
  selected,
  leading = [],
  include,
  emptyText,
  empty,
  headed = false,
  working,
  className,
}: DataListProps) {
  const [search, setSearch] = useState("");
  const settled = useSettled(search);
  const words = settled.trim().slice(0, 200);
  const ids = useMemo(() => sources.map((source) => source.id), [sources]);
  const tables = useListsParts(
    metadataRoutes.tableList,
    sources.map((source) => ({
      params: { id: source.id },
      query: { buildable: "true" as const, limit: TABLES_PART, ...(words ? { q: words } : {}) },
    })),
    (answer) => answer.tables,
  );
  const saved = useSavedQuestions(ids, settled);
  const several = sources.length > 1;
  const groupOf = (source: DataListSource) => (several || headed ? source.name : undefined);
  const workingId = working ? dataOptionId(working) : undefined;
  const tablesKey = tables.map((list) => list.items);

  const { choices, byId } = useMemo(() => {
    const byId = new Map<string, DataOption>();
    const choices: Choice[] = [];
    const add = (option: DataOption, choice: Omit<Choice, "id">, prefix = "") => {
      if (include && !include(option)) return;
      const id = `${prefix}${dataOptionId(option)}`;
      byId.set(id, option);
      choices.push({
        ...choice,
        id,
        selected: selected?.(option) ?? false,
        end: workingId === dataOptionId(option) ? <Working /> : undefined,
      });
    };
    const tableChoice = (table: TableSummary, group: string | undefined) => ({
      label: table.displayName,
      description: table.description ?? undefined,
      group,
      keywords: `${table.name} ${table.schema ?? ""}`,
      icon: <Table2 aria-hidden />,
    });
    for (const option of leading) {
      if (option.kind !== "table") continue;
      add(option, tableChoice(option.table, t("Recently used")), "recent:");
    }
    sources.forEach((source, index) => {
      for (const table of tables[index]?.items ?? []) {
        add({ kind: "table", datasourceId: source.id, table }, tableChoice(table, groupOf(source)));
      }
    });
    for (const source of sources) {
      for (const question of saved.bySource.get(source.id) ?? []) {
        add(
          { kind: "question", datasourceId: source.id, question },
          {
            label: question.name,
            description: question.columnsKnown
              ? (question.description ?? undefined)
              : t("Written in SQL and not run since it changed. Run it first."),
            group: several
              ? t("Saved questions in {source}", { source: source.name })
              : t("Saved questions"),
            icon: <ChartColumnBig aria-hidden />,
          },
        );
      }
    }
    return { choices, byId };
  }, [
    sources,
    leading,
    ...tablesKey,
    saved.bySource,
    selected,
    include,
    several,
    headed,
    workingId,
  ]);

  // Each source's tables end with what is still to come of them: placeholders while a part is
  // on its way, and the place that asks for the next part as it comes into view.
  const groups: ChoiceGroup[] = sources.map((source, index) => {
    const list = tables[index];
    const coming =
      list !== undefined &&
      (list.isPending || list.loadingMore || list.hasMore || list.error !== null);
    return { group: groupOf(source), end: coming ? <PartEnd list={list} /> : undefined };
  });

  // While the lists for what is typed are on their way, the list says so in a line; a list that
  // could not be read says so with Retry.
  const waiting = settled !== search || saved.pending || tables.some((list) => list.isPending);
  const failedTables = sources.flatMap((source, index) => {
    const list = tables[index];
    return list && list.error !== null && (list.items.length === 0 || list.moreFailed)
      ? [{ source, list }]
      : [];
  });
  const footer =
    failedTables.length > 0 || saved.failed ? (
      <>
        {failedTables.map(({ source, list }) => (
          <p className="question-data__state" role="status" key={source.id}>
            {several || headed
              ? t("Tables of {source} could not be listed.", { source: source.name })
              : t("Tables could not be listed.")}{" "}
            <Button
              size="compact"
              variant="quiet"
              onClick={() => (list.moreFailed ? list.loadMore() : list.refetch())}
            >
              {t("Retry")}
            </Button>
          </p>
        ))}
        {saved.failed ? (
          <p className="question-data__state" role="status">
            {t("Saved questions could not be listed.")}{" "}
            <Button size="compact" variant="quiet" onClick={saved.retry}>
              {t("Retry")}
            </Button>
          </p>
        ) : null}
      </>
    ) : waiting ? (
      <p className="question-data__state" role="status">
        {t("Looking for tables and saved questions…")}
      </p>
    ) : undefined;

  const nothing =
    search === "" &&
    !waiting &&
    choices.length === 0 &&
    failedTables.length === 0 &&
    !saved.failed &&
    !saved.hasMore &&
    tables.every((list) => !list.hasMore);
  if (nothing && empty !== undefined) return <>{empty}</>;

  return (
    <ChoiceList
      className={className}
      choices={choices}
      groups={groups}
      label={t("Data")}
      searchLabel={t("Search tables and saved questions")}
      emptyText={emptyText}
      onSearch={setSearch}
      footer={footer}
      busy={working !== undefined}
      more={
        saved.hasMore && !waiting ? (
          <LoadMore
            hasMore
            onMore={saved.loadMore}
            loading={saved.loadingMore}
            failed={saved.moreFailed}
          />
        ) : undefined
      }
      onChoose={(choice) => {
        if (working !== undefined) return;
        const option = byId.get(choice.id);
        if (option) onChoose(option);
      }}
    />
  );
}

/** Said at the end of a choice whose tables are being read before it is made. */
function Working() {
  return <span className="question-data__working">{t("Opening…")}</span>;
}

/**
 * The end of one source's tables: placeholders while a part is on its way,
 * and, while more remain, the place that asks for the next part as it comes
 * into view. Hidden from assistive technology, which hears the list's
 * state in its footer; the keyboard reaches it by moving to the group's
 * last table, which scrolls it into view.
 */
function PartEnd({ list }: { list: ListParts<TableSummary> }) {
  const sentinel = useRef<HTMLDivElement>(null);
  const latest = useRef(list.loadMore);
  latest.current = list.loadMore;
  const asking = list.hasMore && !list.loadingMore && !list.moreFailed && !list.isPending;
  useEffect(() => {
    const element = sentinel.current;
    if (!asking || !element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [asking]);
  if (list.error !== null && (list.items.length === 0 || list.moreFailed)) {
    return (
      <div className="question-data__part-end" aria-hidden="true">
        {t("Could not be listed.")}
      </div>
    );
  }
  if (list.isPending || list.loadingMore) {
    return (
      <div className="question-data__part-end" aria-hidden="true">
        <Skeleton height={28} />
        <Skeleton height={28} />
      </div>
    );
  }
  if (!list.hasMore) return null;
  return <div className="question-data__part-end" aria-hidden="true" ref={sentinel} />;
}
