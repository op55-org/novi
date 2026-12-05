import "./placeholders.css";
import { Database, KeyRound, LogIn, Settings, Table2, Users, UsersRound } from "lucide-react";
import type { ReactNode } from "react";
import { useMe } from "../../api/index.ts";
import { adminAreas } from "../../app/shell/AdminSidebar.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { EmptyState, Link, NoAccess, PageHeader } from "../../ui/index.ts";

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
