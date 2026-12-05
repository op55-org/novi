import "./dashboard.css";
import { dashboardRoutes, isNoviError } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { LayoutDashboard } from "lucide-react";
import { apiQuery } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { EmptyState, ErrorState, Loading, NoAccess, Skeleton } from "../../ui/index.ts";
import { DashboardView } from "./Dashboard.tsx";

/**
 * `/dashboard/:id`: a dashboard, viewed and edited. Loaded when its route
 * is first opened, with the grid library behind its editor loaded when
 * editing starts.
 */

const route = getRouteApi("/app/dashboard/$id");

export function DashboardPage() {
  const { id } = route.useParams();
  const dashboard = useQuery(apiQuery(dashboardRoutes.get, { params: { id } }));

  if (dashboard.isPending) {
    return (
      <Page title={t("Dashboard")} width="full">
        <Loading label={t("Loading the dashboard")}>
          <div className="dash" aria-hidden>
            <div className="dash__header">
              <Skeleton width={320} height={34} />
            </div>
            <div className="dash-skeleton">
              <Skeleton height={176} radius="card" />
              <Skeleton height={176} radius="card" />
              <Skeleton height={376} radius="card" />
              <Skeleton height={376} radius="card" />
            </div>
          </div>
        </Loading>
      </Page>
    );
  }
  if (dashboard.isError) {
    const error = dashboard.error;
    return (
      <Page title={t("Dashboard")} width="full">
        {isNoviError(error) && error.code === "forbidden" ? (
          <NoAccess what={t("this dashboard")} headingLevel={1} />
        ) : isNoviError(error) && error.code === "not-found" ? (
          <EmptyState
            icon={<LayoutDashboard />}
            title={t("This dashboard does not exist")}
            description={t("It may have been deleted, or the link is mistyped.")}
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not load this dashboard")}
            error={error}
            onRetry={() => void dashboard.refetch()}
            headingLevel={1}
          />
        )}
      </Page>
    );
  }
  return <DashboardView key={dashboard.data.id} dashboard={dashboard.data} />;
}
