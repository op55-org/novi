import "./dashboard.css";
import { dashboardRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { apiQuery, keptRead } from "../../api/index.ts";
import { LostPage } from "../../app/shell/LostPage.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { Loading, Skeleton } from "../../ui/index.ts";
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

  const kept = keptRead(dashboard);

  if (kept.state === "pending") {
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
  if (kept.state === "lost") {
    return (
      <Page title={t("Dashboard")} width="full">
        <LostPage
          lost={kept}
          what={t("this dashboard")}
          missing={t("This dashboard is not available")}
          failed={t("Novi could not load this dashboard")}
        />
      </Page>
    );
  }
  return <DashboardView key={kept.data.id} dashboard={kept.data} unread={kept.unread} />;
}
