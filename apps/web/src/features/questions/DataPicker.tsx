import type { TableMetadata } from "@novi/core";
import { useQueries } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Table2 } from "lucide-react";
import { useMemo } from "react";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { ButtonLink, EmptyState, ErrorState, Loading, SkeletonText } from "../../ui/index.ts";
import { DataList, type DataSourceTables, dataOptionId } from "./DataList.tsx";
import { tablesQuery, useDatasources } from "./metadata.ts";
import { recentTables, rememberTable } from "./recent.ts";
import type { Choice } from "./sentence/ChoiceList.tsx";
import { newQuestionSearch, queryableTables } from "./start.ts";

/**
 * "New question" asks one thing: what data? Every data source's tables the
 * person may build on, searchable, the ones they used recently first, each
 * with its description, then the saved questions they may build on.
 * `forDashboard` is the dashboard the question is built for, kept in the
 * address of the question that follows.
 */
export function DataPicker({ forDashboard }: { forDashboard?: string | undefined } = {}) {
  const navigate = useNavigate();
  const me = useMe();
  const datasources = useDatasources();
  const usable = useMemo(
    () => (datasources.data?.datasources ?? []).filter((source) => source.access.canQuery),
    [datasources.data],
  );
  const tables = useQueries({ queries: usable.map((source) => tablesQuery(source.id)) });
  const loaded = tables.every((entry) => entry.data !== undefined || entry.isError);

  const sources = useMemo<DataSourceTables[]>(
    () =>
      usable.map((source, index) => ({
        id: source.id,
        name: source.name,
        tables: tables[index]?.data?.tables ?? [],
      })),
    // Each table list's answer is read through `loaded` and the lists themselves.
    [usable, tables, loaded],
  );
  const recent = useMemo(() => {
    const listed = new Map<string, TableMetadata>();
    for (const source of sources) {
      for (const table of queryableTables(source.tables)) {
        listed.set(dataOptionId({ kind: "table", datasourceId: source.id, table }), table);
      }
    }
    const choices: Choice[] = [];
    for (const entry of recentTables()) {
      const id = JSON.stringify([entry.datasourceId, entry.schema, entry.table]);
      const table = listed.get(id);
      if (!table) continue;
      choices.push({
        id: `recent:${id}`,
        label: table.displayName,
        description: table.description ?? undefined,
        group: t("Recently used"),
        keywords: `${table.name} ${table.schema ?? ""}`,
        icon: <Table2 aria-hidden />,
      });
    }
    return choices;
  }, [sources]);
  const anyTable = sources.some((source) => queryableTables(source.tables).length > 0);

  if (datasources.isPending || !loaded) {
    return (
      <Loading label={t("Loading your data")}>
        <SkeletonText lines={6} />
      </Loading>
    );
  }
  if (datasources.isError) {
    return (
      <ErrorState
        title={t("Novi could not list your data")}
        error={datasources.error}
        onRetry={() => void datasources.refetch()}
      />
    );
  }
  if (!anyTable) {
    return (
      <EmptyState
        title={t("No data to ask about yet")}
        description={me.isAdmin ? undefined : t("An administrator can give you access to data.")}
        action={
          me.isAdmin ? (
            <ButtonLink to="/admin/datasources" variant="primary">
              {t("Add a data source")}
            </ButtonLink>
          ) : null
        }
      />
    );
  }

  return (
    <div className="question-picker">
      <DataList
        className="question-picker__list"
        sources={sources}
        headed
        leading={recent}
        emptyText={t("No table or saved question matches.")}
        onChoose={(option) => {
          if (option.kind === "question") {
            // SQL whose columns are not known yet is opened, to be run first.
            if (!option.question.columnsKnown) {
              void navigate({ to: "/question/$id", params: { id: option.question.id } });
              return;
            }
            void navigate({
              to: "/question/new",
              search: {
                ...newQuestionSearch(option.datasourceId, { questionId: option.question.id }),
                dashboard: forDashboard,
              },
            });
            return;
          }
          rememberTable({
            datasourceId: option.datasourceId,
            schema: option.table.schema,
            table: option.table.name,
          });
          void navigate({
            to: "/question/new",
            search: {
              ...newQuestionSearch(option.datasourceId, option.table),
              dashboard: forDashboard,
            },
          });
        }}
      />
    </div>
  );
}
