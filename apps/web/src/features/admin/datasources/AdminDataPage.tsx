import "./datasources.css";
import type { ReactNode } from "react";
import { useMe } from "../../../api/index.ts";
import { adminAreas } from "../../../app/shell/AdminSidebar.tsx";
import { Page } from "../../../app/shell/Page.tsx";
import { t } from "../../../i18n/index.ts";
import { Link, NoAccess } from "../../../ui/index.ts";

export interface AdminDataPageProps {
  title: string;
  /** The path after "Admin": links, then this page's name. */
  crumbs: ReactNode[];
  width?: "measure" | "full";
  children: ReactNode;
}

/** The link to Admin that starts every admin page's breadcrumbs. */
export function adminCrumb(): ReactNode {
  return (
    <Link key="admin" to="/admin" quiet>
      {t("Admin")}
    </Link>
  );
}

/**
 * A page of the data administration areas: data sources and the data
 * model. Someone the server does not let administer data sources is told
 * so, and who can help, instead of the page.
 */
export function AdminDataPage({ title, crumbs, width, children }: AdminDataPageProps) {
  const me = useMe();
  const allowed = adminAreas(me).some((area) => area.to === "/admin/datasources" && area.shown);
  const path = [adminCrumb(), ...crumbs];
  if (!allowed) {
    return (
      <Page title={title} crumbs={path}>
        <DataNoAccess />
      </Page>
    );
  }
  return (
    <Page title={title} crumbs={path} width={width}>
      {children}
    </Page>
  );
}

/** The refusal shown to someone who may not administer data. */
export function DataNoAccess() {
  return (
    <NoAccess
      what={t("data sources")}
      who={t(
        "Only administrators can connect data sources and describe their tables. Ask one if something needs changing.",
      )}
      headingLevel={1}
    />
  );
}
