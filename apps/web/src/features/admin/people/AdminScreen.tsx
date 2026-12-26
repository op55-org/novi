import type { ReactNode } from "react";
import { type ReadAgain, useMe } from "../../../api/index.ts";
import { adminAreas } from "../../../app/shell/AdminSidebar.tsx";
import { Page } from "../../../app/shell/Page.tsx";
import { t } from "../../../i18n/index.ts";
import { Link, NoAccess } from "../../../ui/index.ts";

/** The administration areas these screens belong to, by their path under `/admin`. */
export type PeopleArea =
  | "people"
  | "groups"
  | "permissions"
  | "sign-in"
  | "settings"
  | "agents"
  | "subscriptions"
  | "public-links"
  | "activity";

export interface AdminScreenProps {
  area: PeopleArea;
  title: string;
  /** The path after "Admin": links, then this page's name. */
  crumbs: ReactNode[];
  width?: "measure" | "full" | "narrow";
  /** What the page shows could not be read again (`keptRead`). */
  unread?: ReadAgain | undefined;
  children: ReactNode;
}

/**
 * A page of the people, groups, permissions, sign-in, settings, or agents areas. Someone the
 * server does not let administer the area is told so, and who can help,
 * instead of the page.
 */
export function AdminScreen({ area, title, crumbs, width, unread, children }: AdminScreenProps) {
  const me = useMe();
  const entry = adminAreas(me).find((candidate) => candidate.to === `/admin/${area}`);
  const path = [
    <Link key="admin" to="/admin" quiet>
      {t("Admin")}
    </Link>,
    ...crumbs,
  ];
  if (!entry?.shown) {
    return (
      <Page title={title} crumbs={path}>
        <NoAccess what={(entry?.label ?? title).toLocaleLowerCase()} headingLevel={1} />
      </Page>
    );
  }
  return (
    <Page title={title} crumbs={path} width={width} unread={unread}>
      {children}
    </Page>
  );
}
