import "./home.css";
import { searchRoutes } from "@novi/core";
import { useState } from "react";
import { useListParts } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  EmptyState,
  ErrorState,
  LinkList,
  Loading,
  LoadMore,
  PageHeader,
  SearchField,
  SkeletonText,
} from "../../ui/index.ts";
import { ItemRow } from "../collections/ItemRow.tsx";

/** Every dashboard the person may open, wherever it is: where Home leads when it does not list them all. */
export function DashboardsPage() {
  const [text, setText] = useState("");
  const search = text.trim();
  const found = useListParts(
    searchRoutes.search,
    { query: { type: "dashboard" } },
    (answer) => answer.items,
    { search, keep: true },
  );
  return (
    <Page title={t("Dashboards")} unread={found.unread}>
      <PageHeader title={t("Dashboards")} />
      <div className="dashboards">
        <div className="dashboards__search">
          <SearchField
            value={text}
            onValueChange={setText}
            aria-label={t("Search dashboards")}
            placeholder={t("Search dashboards")}
          />
        </div>
        {found.isPending ? (
          <Loading label={t("Loading the dashboards")}>
            <SkeletonText lines={6} />
          </Loading>
        ) : found.firstError ? (
          <ErrorState
            title={t("Novi could not load the dashboards")}
            error={found.firstError}
            onRetry={found.refetch}
            retrying={found.refetching}
          />
        ) : found.items.length === 0 && !found.boundary ? (
          <EmptyState
            title={
              search === ""
                ? t("No dashboards yet.")
                : t("No dashboards match “{search}”.", { search })
            }
          />
        ) : (
          <>
            <LinkList label={t("Dashboards")}>
              {found.items.map((item) => (
                <ItemRow key={item.id} item={item} words={search} />
              ))}
            </LinkList>
            <LoadMore boundary={found.boundary} />
          </>
        )}
      </div>
    </Page>
  );
}
