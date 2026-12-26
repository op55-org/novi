import "./permissions.css";
import type { ReactNode } from "react";
import type { ReadAgain } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { Link, PageHeader } from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";

/** The permissions screens' views, by the route each is at. */
export type PermissionsView = "data" | "collections" | "access";

/** A permissions page: its title, its three views as links, and the view's content. */
export function PermissionsScreen({
  view,
  actions,
  unread,
  children,
}: {
  view: PermissionsView;
  actions?: ReactNode;
  /** What the page shows could not be read again (`keptRead`). */
  unread?: ReadAgain | undefined;
  children: ReactNode;
}) {
  const title = t("Permissions");
  const name =
    view === "data" ? t("Data") : view === "collections" ? t("Collections") : t("One person");
  return (
    <AdminScreen area="permissions" title={`${name} · ${title}`} crumbs={[title]} unread={unread}>
      <PageHeader title={title} actions={actions} />
      <nav className="perm-views" aria-label={t("Permissions")}>
        <Link
          to="/admin/permissions"
          search={{}}
          className="perm-views__link"
          activeOptions={{ exact: true, includeSearch: false }}
        >
          {t("Data")}
        </Link>
        <Link
          to="/admin/permissions/collections"
          className="perm-views__link"
          activeOptions={{ exact: true }}
        >
          {t("Collections")}
        </Link>
        <Link
          to="/admin/permissions/access"
          search={{}}
          className="perm-views__link"
          activeOptions={{ exact: true, includeSearch: false }}
        >
          {t("One person")}
        </Link>
      </nav>
      <div className="perm-page">{children}</div>
    </AdminScreen>
  );
}
