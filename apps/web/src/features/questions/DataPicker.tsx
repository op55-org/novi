import type { DatasourceSummary, TableMetadata } from "@novi/core";
import { useQueries } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Database, Table2 } from "lucide-react";
import { useMemo } from "react";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { ButtonLink, EmptyState, ErrorState, Loading, SkeletonText } from "../../ui/index.ts";
import { tablesQuery, useDatasources } from "./metadata.ts";
import { recentTables, rememberTable } from "./recent.ts";
import { type Choice, ChoiceList } from "./sentence/ChoiceList.tsx";
import { newQuestionSearch, queryableTables } from "./start.ts";

/**
 * "New question" asks one thing: what data? Every data source's tables the
 * person may build on, searchable, the ones they used recently first, each
 * with its description. `forDashboard` is the dashboard the question is
 * built for, kept in the address of the question that follows.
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

  const choices = useMemo(() => {
    const byId = new Map<string, { source: DatasourceSummary; table: TableMetadata }>();
    const listed: Choice[] = [];
    usable.forEach((source, index) => {
      for (const table of queryableTables(tables[index]?.data?.tables ?? [])) {
        const id = JSON.stringify([source.id, table.schema, table.name]);
        byId.set(id, { source, table });
        listed.push({
          id,
          label: table.displayName,
          description: table.description ?? undefined,
          group: usable.length > 1 || source.name ? source.name : undefined,
          keywords: `${table.name} ${table.schema ?? ""}`,
          icon: <Table2 aria-hidden />,
        });
      }
    });
    const recent: Choice[] = [];
    for (const entry of recentTables()) {
      const id = JSON.stringify([entry.datasourceId, entry.schema, entry.table]);
      const found = listed.find((choice) => choice.id === id);
      if (found) recent.push({ ...found, id: `recent:${id}`, group: t("Recently used") });
    }
    return { all: [...recent, ...listed], byId };
    // Each table list's answer is read through `loaded` and the lists themselves.
  }, [usable, tables, loaded]);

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
  if (choices.all.length === 0) {
    return (
      <EmptyState
        icon={<Database />}
        title={t("No data to ask about yet")}
        description={
          me.isAdmin
            ? t("Connect a database, and its tables will be listed here.")
            : t(
                "An administrator connects databases and decides who may use them. Ask one to give you data to explore.",
              )
        }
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
      <ChoiceList
        className="question-picker__list"
        choices={choices.all}
        label={t("Tables")}
        searchLabel={t("Search tables")}
        emptyText={t("No table matches. Try another word, or browse your data.")}
        onChoose={(choice) => {
          const entry = choices.byId.get(choice.id.replace(/^recent:/, ""));
          if (!entry) return;
          rememberTable({
            datasourceId: entry.source.id,
            schema: entry.table.schema,
            table: entry.table.name,
          });
          void navigate({
            to: "/question/new",
            search: { ...newQuestionSearch(entry.source.id, entry.table), dashboard: forDashboard },
          });
        }}
      />
    </div>
  );
}
