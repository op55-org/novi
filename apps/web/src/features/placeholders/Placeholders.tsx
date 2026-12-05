import "./placeholders.css";
import { dashboardRoutes, isNoviError, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import {
  ChartColumnBig,
  Database,
  FileQuestion,
  KeyRound,
  LayoutDashboard,
  LogIn,
  Settings,
  SquareCode,
  Table2,
  Users,
  UsersRound,
} from "lucide-react";
import type { ReactNode } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { adminAreas } from "../../app/shell/AdminSidebar.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  EmptyState,
  ErrorState,
  Link,
  Loading,
  NoAccess,
  PageHeader,
  Skeleton,
} from "../../ui/index.ts";
import { collectionParam } from "../collections/items.tsx";

/**
 * Pages of areas that are designed but not built yet. Each says what will be
 * here, so navigation works end to end and nobody meets a blank page.
 */

function Coming({
  title,
  icon,
  heading,
  description,
  crumbs,
}: {
  title: string;
  icon: ReactNode;
  heading: string;
  description: string;
  crumbs?: ReactNode[];
}) {
  return (
    <Page title={title} crumbs={crumbs}>
      <PageHeader title={title} />
      <EmptyState icon={icon} title={heading} description={description} headingLevel={2} />
    </Page>
  );
}

export function BrowsePage() {
  return (
    <Coming
      title={t("Browse data")}
      icon={<Database />}
      heading={t("Your data will be listed here")}
      description={t(
        "Each data source and its tables, with what they hold. Opening a table starts a question about it.",
      )}
    />
  );
}

const newQuestionRoute = getRouteApi("/app/question/new");

export function NewQuestionPage() {
  const { mode } = newQuestionRoute.useSearch();
  return mode === "sql" ? (
    <Coming
      title={t("New SQL query")}
      icon={<SquareCode />}
      heading={t("The SQL editor will be here")}
      description={t(
        "Write SQL against a data source with completion for its tables and fields, run it, and chart the result.",
      )}
    />
  ) : (
    <Coming
      title={t("New question")}
      icon={<ChartColumnBig />}
      heading={t("The question builder will be here")}
      description={t(
        "Pick a table, then sum, group, filter, and sort it. The question reads as a sentence you change in place, and the chart follows.",
      )}
    />
  );
}

const questionRoute = getRouteApi("/app/question/$id");

export function QuestionPage() {
  const { id } = questionRoute.useParams();
  const question = useQuery(apiQuery(questionRoutes.get, { params: { id } }));
  return (
    <Saved
      kind="question"
      state={question}
      icon={<ChartColumnBig />}
      heading={t("This question will open here")}
      description={t(
        "Its sentence, its chart, and its settings. Opening saved questions comes with the question builder.",
      )}
    />
  );
}

const dashboardRoute = getRouteApi("/app/dashboard/$id");

export function DashboardPage() {
  const { id } = dashboardRoute.useParams();
  const dashboard = useQuery(apiQuery(dashboardRoutes.get, { params: { id } }));
  return (
    <Saved
      kind="dashboard"
      state={dashboard}
      icon={<LayoutDashboard />}
      heading={t("This dashboard will open here")}
      description={t("Its cards, its filters, and its tabs, and an editing mode to arrange them.")}
    />
  );
}

/** A saved question or dashboard's page: its name, where it is, and what will be here. */
function Saved({
  kind,
  state,
  icon,
  heading,
  description,
}: {
  kind: "question" | "dashboard";
  state: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    data?: { name: string; description: string | null; collectionId: string | null } | undefined;
    refetch: () => unknown;
  };
  icon: ReactNode;
  heading: string;
  description: string;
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
            icon={<FileQuestion />}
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
      <EmptyState icon={icon} title={heading} description={description} />
    </Page>
  );
}

const ADMIN_ICONS: Record<string, ReactNode> = {
  "/admin/datasources": <Database aria-hidden />,
  "/admin/data-model": <Table2 aria-hidden />,
  "/admin/people": <Users aria-hidden />,
  "/admin/groups": <UsersRound aria-hidden />,
  "/admin/permissions": <KeyRound aria-hidden />,
  "/admin/sign-in": <LogIn aria-hidden />,
  "/admin/settings": <Settings aria-hidden />,
};

/** What each administration area is for, in a sentence. */
function adminDescriptions(): Record<string, string> {
  return {
    "/admin/datasources": t("Connect databases, test connections, and choose who may use them."),
    "/admin/data-model": t(
      "Name tables and fields the way people talk, and hide what nobody needs.",
    ),
    "/admin/people": t("Invite people, reset passwords, and deactivate accounts."),
    "/admin/groups": t("Put people in groups, which is how access is given."),
    "/admin/permissions": t("Decide what each group may see and build, written as sentences."),
    "/admin/sign-in": t("Single sign-on and how passwords are used."),
    "/admin/settings": t("The site's name, its time zone, and the day weeks start."),
  };
}

/** Admin's first page: each area the person may administer, with what it is for. */
export function AdminHomePage() {
  const me = useMe();
  const descriptions = adminDescriptions();
  return (
    <Page title={t("Admin")}>
      <PageHeader
        title={t("Admin")}
        description={t("Set Novi up for everyone: its data, its people, and who sees what.")}
      />
      <ul className="placeholder__areas">
        {adminAreas(me)
          .filter((area) => area.shown)
          .map((area) => (
            <li key={area.to}>
              <Link to={area.to} className="placeholder__area" data-quiet="">
                {ADMIN_ICONS[area.to]}
                <strong>{area.label}</strong>
                <span>{descriptions[area.to]}</span>
              </Link>
            </li>
          ))}
      </ul>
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
      icon={ADMIN_ICONS[to]}
      heading={t("{area} will be managed here", { area: entry.label })}
      description={adminDescriptions()[to] ?? ""}
    />
  );
}
