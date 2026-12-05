import { Database, Folder, House, Settings, Trash2 } from "lucide-react";
import { useMe } from "../../api/index.ts";
import { CollectionTree } from "../../features/collections/CollectionTree.tsx";
import { t } from "../../i18n/index.ts";
import { Link, Logo } from "../../ui/index.ts";
import { useShell } from "./context.ts";
import { NavItem } from "./NavItem.tsx";
import { NewMenu } from "./NewMenu.tsx";
import { UserMenu } from "./UserMenu.tsx";

/** Whether a person may open any administration screen. */
export function canAdminister(me: ReturnType<typeof useMe>): boolean {
  return me.isAdmin || Object.values(me.can).some(Boolean);
}

/** The app's sidebar: New, Home, Browse data, the collections, and at the bottom Admin and the person. */
export function Sidebar() {
  const me = useMe();
  const { collapsed } = useShell();
  return (
    <>
      <div className="app-sidebar__scroll">
        <div className="app-sidebar__top">
          <Link to="/" className="app-sidebar__home" data-quiet="" aria-label={t("Novi, home")}>
            <Logo />
          </Link>
        </div>
        <NewMenu />
        <nav aria-label={t("Main")} className="app-nav">
          <NavItem
            to="/"
            activeOptions={{ exact: true }}
            icon={<House aria-hidden />}
            label={t("Home")}
          />
          <NavItem to="/browse" icon={<Database aria-hidden />} label={t("Browse data")} />
          {collapsed ? (
            <NavItem
              to="/collection/$id"
              params={{ id: "root" }}
              icon={<Folder aria-hidden />}
              label={t("Collections")}
            />
          ) : (
            <div className="app-nav__section">
              <h2 className="app-nav__heading">
                <Link to="/collection/$id" params={{ id: "root" }} data-quiet="">
                  {t("Collections")}
                </Link>
              </h2>
              <CollectionTree />
            </div>
          )}
          <NavItem to="/trash" icon={<Trash2 aria-hidden />} label={t("Trash")} />
        </nav>
      </div>
      <div className="app-sidebar__footer">
        {canAdminister(me) ? (
          <NavItem to="/admin" icon={<Settings aria-hidden />} label={t("Admin")} />
        ) : null}
        <UserMenu />
      </div>
    </>
  );
}
