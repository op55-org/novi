import { canBuildOn } from "@novi/query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { useMe, useTables } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { ButtonLink, EmptyState, ErrorState, Loading, SkeletonText } from "../../ui/index.ts";
import { DataList, type DataOption } from "./DataList.tsx";
import { useDatasources } from "./metadata.ts";
import { recentTables, rememberTable } from "./recent.ts";
import { buildsQuestions, newQuestionSearch } from "./start.ts";

/**
 * "New question" asks one thing: what data? Every data source's tables the
 * person may build on, searchable, the ones they used recently first (each
 * checked against what the server says of it now), each with its
 * description, then the saved questions they may build on.
 * `forDashboard` is the dashboard the question is built for, `owned` the
 * dashboard's own question it changes, when it is one, and `startedIn` the
 * collection it was started in, all kept in the address of the question
 * that follows.
 */
export function DataPicker({
  forDashboard,
  owned,
  startedIn,
}: {
  forDashboard?: string | undefined;
  owned?: string | undefined;
  startedIn?: string | undefined;
} = {}) {
  const navigate = useNavigate();
  const me = useMe();
  const datasources = useDatasources();
  const usable = useMemo(
    () => (datasources.data?.datasources ?? []).filter(buildsQuestions),
    [datasources.data],
  );
  const sources = useMemo(
    () => usable.map((source) => ({ id: source.id, name: source.name })),
    [usable],
  );
  // What the browser remembers, on the sources still listed, read by name.
  const remembered = useMemo(() => {
    const listed = new Set(usable.map((source) => source.id));
    return recentTables()
      .filter((entry) => listed.has(entry.datasourceId))
      .map((entry) => ({
        datasourceId: entry.datasourceId,
        schema: entry.schema,
        table: entry.table,
      }));
  }, [usable]);
  const checked = useTables(remembered);
  const recent: DataOption[] = remembered.flatMap((address, index) => {
    const table = checked[index]?.data;
    const source = usable.find((each) => each.id === address.datasourceId);
    return table && !checked[index]?.isError && canBuildOn(table, source?.capabilities)
      ? [{ kind: "table" as const, datasourceId: address.datasourceId, table }]
      : [];
  });

  if (datasources.isPending) {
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
  const nothing = (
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
  if (usable.length === 0) return nothing;

  return (
    <div className="question-picker">
      <DataList
        className="question-picker__list"
        sources={sources}
        headed
        leading={recent}
        emptyText={t("No table or saved question matches.")}
        empty={nothing}
        onChoose={(option) => {
          if (option.kind === "question") {
            // One whose columns cannot be read is opened: SQL to be run first, a builder to be copied.
            if (!option.question.columnsKnown) {
              void navigate({ to: "/question/$id", params: { id: option.question.id } });
              return;
            }
            void navigate({
              to: "/question/new",
              search: {
                ...newQuestionSearch(option.datasourceId, { questionId: option.question.id }),
                dashboard: forDashboard,
                owned,
                collection: startedIn,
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
              owned,
              collection: startedIn,
            },
          });
        }}
      />
    </div>
  );
}
