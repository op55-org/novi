import type { SourceQuestion, TableMetadata } from "@novi/core";
import { ChartColumnBig, Table2 } from "lucide-react";
import { useMemo, useState } from "react";
import { t } from "../../i18n/index.ts";
import { Button, LoadMore } from "../../ui/index.ts";
import { type Choice, ChoiceList } from "./sentence/ChoiceList.tsx";
import { useSavedQuestions, useSettled } from "./sources.ts";
import { queryableTables } from "./start.ts";

/** Data a question can read: a table, or a saved question, of a data source. */
export type DataOption =
  | { kind: "table"; datasourceId: string; table: TableMetadata }
  | { kind: "question"; datasourceId: string; question: SourceQuestion };

/** A data source's tables, as its list of tables gives them, to list beside its saved questions. */
export interface DataSourceTables {
  id: string;
  /** Its name, heading its tables where several sources are listed. */
  name: string;
  tables: readonly TableMetadata[];
}

/** A key for an option, for a choice's id. */
export const dataOptionId = (option: DataOption): string =>
  option.kind === "table"
    ? JSON.stringify([option.datasourceId, option.table.schema, option.table.name])
    : JSON.stringify([option.datasourceId, option.question.id]);

export interface DataListProps {
  sources: readonly DataSourceTables[];
  onChoose: (option: DataOption) => void;
  /** The option chosen now, marked in the list. */
  selected?: ((option: DataOption) => boolean) | undefined;
  /** Choices listed first ("Recently used"), each standing for one of the options by its id. */
  leading?: readonly Choice[] | undefined;
  /** Leaves out an option (the data a question already reads, say). */
  include?: ((option: DataOption) => boolean) | undefined;
  emptyText?: string | undefined;
  /** Heads each source's tables with its name, even where one source is listed. */
  headed?: boolean | undefined;
  className?: string | undefined;
}

/**
 * The data a person may build a question on: each source's tables they
 * may query, then the saved questions they may build on, searchable, read
 * a part at a time as the list is scrolled to its end. A question written
 * in SQL whose columns are not known yet is listed with what to do: run it
 * first.
 */
export function DataList({
  sources,
  onChoose,
  selected,
  leading = [],
  include,
  emptyText,
  headed = false,
  className,
}: DataListProps) {
  const [search, setSearch] = useState("");
  const settled = useSettled(search);
  const ids = useMemo(() => sources.map((source) => source.id), [sources]);
  const saved = useSavedQuestions(ids, settled);
  const several = sources.length > 1;

  const { choices, byId } = useMemo(() => {
    const byId = new Map<string, DataOption>();
    const choices: Choice[] = [];
    const add = (option: DataOption, choice: Omit<Choice, "id">) => {
      if (include && !include(option)) return;
      const id = dataOptionId(option);
      byId.set(id, option);
      choices.push({ ...choice, id, selected: selected?.(option) ?? false });
    };
    for (const source of sources) {
      for (const table of queryableTables(source.tables)) {
        add(
          { kind: "table", datasourceId: source.id, table },
          {
            label: table.displayName,
            description: table.description ?? undefined,
            group: several || headed ? source.name : undefined,
            keywords: `${table.name} ${table.schema ?? ""}`,
            icon: <Table2 aria-hidden />,
          },
        );
      }
    }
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
  }, [sources, saved.bySource, selected, include, several, headed]);

  // While the saved questions for what is typed are on their way, the list says so in a line.
  const waiting = saved.pending || settled !== search;
  const footer = saved.failed ? (
    <p className="question-data__state" role="status">
      {t("Saved questions could not be listed.")}{" "}
      <Button size="compact" variant="quiet" onClick={saved.retry}>
        {t("Retry")}
      </Button>
    </p>
  ) : waiting ? (
    <p className="question-data__state" role="status">
      {t("Looking for saved questions…")}
    </p>
  ) : undefined;

  return (
    <ChoiceList
      className={className}
      choices={[
        ...leading.filter((choice) => byId.has(choice.id.replace(/^recent:/, ""))),
        ...choices,
      ]}
      label={t("Data")}
      searchLabel={t("Search tables and saved questions")}
      emptyText={emptyText}
      onSearch={setSearch}
      footer={footer}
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
        const option = byId.get(choice.id.replace(/^recent:/, ""));
        if (option) onChoose(option);
      }}
    />
  );
}
