import "./placeholders.css";
import { dashboardRoutes, isNoviError } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { adminAreas } from "../../app/shell/AdminSidebar.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  EmptyState,
  ErrorState,
  Link,
  LinkList,
  LinkListItem,
  Loading,
  NoAccess,
  PageHeader,
  Skeleton,
} from "../../ui/index.ts";
import { collectionParam } from "../collections/items.tsx";

/**
 * Pages of areas that are designed but not built yet. Each says, in a
 * line, what will be here, so navigation works end to end and nobody meets
 * a blank page.
 */

function Coming({
  title,
  heading,
  crumbs,
}: {
  title: string;
  heading: string;
  crumbs?: ReactNode[];
}) {
  return (
    <Page title={title} crumbs={crumbs}>
      <PageHeader title={title} />
      <EmptyState title={heading} headingLevel={2} />
    </Page>
  );
}

const dashboardRoute = getRouteApi("/app/dashboard/$id");

export function DashboardPage() {
  const { id } = dashboardRoute.useParams();
  const dashboard = useQuery(apiQuery(dashboardRoutes.get, { params: { id } }));
  return <Saved kind="dashboard" state={dashboard} heading={t("This dashboard will open here.")} />;
}

/** A saved question or dashboard's page: its name, where it is, and what will be here. */
function Saved({
  kind,
  state,
  heading,
}: {
  kind: "question" | "dashboard";
  state: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data?: { name: string; description: string | null; collectionId: string | null } | undefined;
    refetch: () => unknown;
  };
  heading: string;
}) {
  const what = kind === "question" ? t("this question") : t("this dashboard");
  if (state.isPending) {
    return (
      <Page title={kind === "question" ? t("Question") : t("Dashboard")} width="full">
        <Loading>
          <Skeleton width={320} height={28} />
        </Loading>
      </Page>
    );
  }
  if (state.isError || !state.data) {
    const error = state.error;
    return (
      <Page title={kind === "question" ? t("Question") : t("Dashboard")} width="full">
        {isNoviError(error) && error.code === "forbidden" ? (
          <NoAccess what={what} headingLevel={1} />
        ) : isNoviError(error) && error.code === "not-found" ? (
          <EmptyState
            title={
              kind === "question"
                ? t("This question does not exist")
                : t("This dashboard does not exist")
            }
            description={t("It may have been deleted, or the link is mistyped.")}
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not load {what}", { what })}
            error={error}
            onRetry={() => void state.refetch()}
            headingLevel={1}
          />
        )}
      </Page>
    );
  }
  const data = state.data;
  const crumbs: ReactNode[] = data.collectionId
    ? [
        <Link
          key="collection"
          to="/collection/$id"
          params={{ id: collectionParam(data.collectionId) }}
          data-quiet=""
        >
          {t("Collection")}
        </Link>,
        data.name,
      ]
    : [data.name];
  return (
    <Page title={data.name} crumbs={crumbs} width="full">
      <PageHeader title={data.name} description={data.description} />
      <EmptyState title={heading} />
    </Page>
  );
}

/** Admin's first page: each area the person may administer. */
export function AdminHomePage() {
  const me = useMe();
  return (
    <Page title={t("Admin")}>
      <PageHeader title={t("Admin")} />
      <LinkList label={t("Admin")} className="placeholder__areas">
        {adminAreas(me)
          .filter((area) => area.shown)
          .map((area) => (
            <LinkListItem
              key={area.to}
              link={<Link to={area.to} quiet />}
              icon={area.icon}
              name={area.label}
            />
          ))}
      </LinkList>
    </Page>
  );
}

export type AdminArea =
  | "datasources"
  | "data-model"
  | "people"
  | "groups"
  | "permissions"
  | "sign-in"
  | "settings";

/** An administration area, designed but not built yet. */
export function AdminAreaPage({ area }: { area: AdminArea }) {
  const me = useMe();
  const to = `/admin/${area}` as const;
  const entry = adminAreas(me).find((candidate) => candidate.to === to);
  if (!entry) return null;
  if (!entry.shown) {
    return (
      <Page
        title={entry.label}
        crumbs={[
          <Link key="admin" to="/admin" data-quiet="">
            {t("Admin")}
          </Link>,
          entry.label,
        ]}
      >
        <NoAccess what={entry.label.toLocaleLowerCase()} headingLevel={1} />
      </Page>
    );
  }
  return (
    <Coming
      title={entry.label}
      crumbs={[
        <Link key="admin" to="/admin" data-quiet="">
          {t("Admin")}
        </Link>,
        entry.label,
      ]}
      heading={t("{area} will be managed here.", { area: entry.label })}
    />
  );
}
