import "./placeholders.css";
import type { ReactNode } from "react";
import { useMe } from "../../api/index.ts";
import { adminAreas } from "../../app/shell/AdminSidebar.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { EmptyState, Link, LinkList, LinkListItem, NoAccess, PageHeader } from "../../ui/index.ts";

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
