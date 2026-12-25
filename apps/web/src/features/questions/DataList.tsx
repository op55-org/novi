import { metadataRoutes, type SourceQuestion, type TableSummary } from "@novi/core";
import { tableNames } from "@novi/query";
import { ChartColumnBig, Table2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useListsParts } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { listEnd } from "../../ui/index.ts";
import { type Choice, type ChoiceGroup, ChoiceList } from "./sentence/ChoiceList.tsx";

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
  const tables = useListsParts(
    metadataRoutes.tableList,
    sources.map((source) => ({
      params: { id: source.id },
      query: { buildable: "true" as const, limit: TABLES_PART },
    })),
    (answer) => answer.tables,
    { search },
  );
  const saved = useListsParts(
    metadataRoutes.questions,
    sources.map((source) => ({ params: { id: source.id }, query: { limit: TABLES_PART } })),
    (answer) => answer.questions,
    { search },
  );
  const savedGroup = (source: DataListSource) =>
    sources.length > 1
      ? t("Saved questions in {source}", { source: source.name })
      : t("Saved questions");
  const several = sources.length > 1;
  const groupOf = (source: DataListSource) => (several || headed ? source.name : undefined);
  const workingId = working ? dataOptionId(working) : undefined;

  const byId = new Map<string, DataOption>();
  const choices: Choice[] = [];
  const add = (option: DataOption, choice: Omit<Choice, "id">, prefix = "") => {
    if (include && !include(option)) return;
    const id = `${prefix}${dataOptionId(option)}`;
    byId.set(id, option);
    choices.push({
      ...choice,
      groupId: prefix || `${option.kind}:${option.datasourceId}`,
      id,
      selected: selected?.(option) ?? false,
      end: workingId === dataOptionId(option) ? <Working /> : undefined,
    });
  };
  const tableChoice = (
    name: ReturnType<typeof tableNames>,
    table: TableSummary,
    group: string | undefined,
  ) => ({
    label: name(table).label,
    description: table.description ?? undefined,
    group,
    keywords: `${table.name} ${table.schema ?? ""}`,
    icon: <Table2 aria-hidden />,
  });
  const recentName = tableNames(
    leading.flatMap((option) => (option.kind === "table" ? [option.table] : [])),
    { sources },
  );
  for (const option of search.trim() ? [] : leading) {
    if (option.kind !== "table") continue;
    add(option, tableChoice(recentName, option.table, t("Recently used")), "recent:");
  }
  sources.forEach((source, index) => {
    const listed = tables[index]?.items ?? [];
    const name = tableNames(listed);
    for (const table of listed) {
      add(
        { kind: "table", datasourceId: source.id, table },
        tableChoice(name, table, groupOf(source)),
      );
    }
  });
  for (const [index, source] of sources.entries()) {
    for (const question of saved[index]?.items ?? []) {
      add(
        { kind: "question", datasourceId: source.id, question },
        {
          label: question.name,
          description: question.columnsKnown
            ? (question.description ?? undefined)
            : question.native
              ? t("Written in SQL and not run since it changed. Run it first.")
              : t("Its column names are used up. Save it as a new question first."),
          group: savedGroup(source),
          icon: <ChartColumnBig aria-hidden />,
        },
      );
    }
  }
  const groups: ChoiceGroup[] = [{ groupId: "recent:", group: t("Recently used") }];
  for (const [index, source] of sources.entries()) {
    const list = tables[index];
    if (list)
      groups.push({
        groupId: `table:${source.id}`,
        group: groupOf(source),
        end: listEnd({
          list,
          failure:
            several || headed
              ? t("Tables of {source} could not be listed.", { source: source.name })
              : t("Tables could not be listed."),
          className: "question-data__part-end",
        }),
      });
  }
  for (const [index, source] of sources.entries()) {
    const list = saved[index];
    if (list && !list.isPending)
      groups.push({
        groupId: `question:${source.id}`,
        group: savedGroup(source),
        end: listEnd({ list, failure: t("Saved questions could not be listed.") }),
      });
  }
  const waiting = [...tables, ...saved].some((list) => list.isPending);
  const footer = waiting ? (
    <p className="question-data__state" role="status">
      {t("Looking for tables and saved questions…")}
    </p>
  ) : undefined;
  const nothing =
    search === "" && !waiting && choices.length === 0 && !groups.some((group) => group.end);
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
