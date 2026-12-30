import type { Me } from "@novi/core";
import {
  ArrowLeft,
  Bot,
  Database,
  History,
  KeyRound,
  Link2,
  LogIn,
  Mail,
  Settings,
  ShieldCheck,
  Table2,
  Users,
  UsersRound,
} from "lucide-react";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { NavItem } from "./NavItem.tsx";
import { UserMenu } from "./UserMenu.tsx";

/** The administration areas, in the order the sidebar lists them. */
export function adminAreas(me: Me) {
  return [
    {
      to: "/admin/datasources",
      label: t("Data sources"),
      icon: <Database aria-hidden />,
      shown: me.isAdmin || me.can.manageDataSources,
    },
    {
      to: "/admin/data-model",
      label: t("Data model"),
      icon: <Table2 aria-hidden />,
      shown: me.isAdmin || me.can.manageDataSources,
    },
    {
      to: "/admin/people",
      label: t("People"),
      icon: <Users aria-hidden />,
      shown: me.isAdmin || me.can.managePeople,
    },
    {
      to: "/admin/groups",
      label: t("Groups"),
      icon: <UsersRound aria-hidden />,
      shown: me.isAdmin || me.can.managePeople,
    },
    {
      to: "/admin/permissions",
      label: t("Permissions"),
      icon: <KeyRound aria-hidden />,
      shown: me.isAdmin || me.can.managePermissions,
    },
    {
      to: "/admin/sign-in",
      label: t("Sign-in"),
      icon: <LogIn aria-hidden />,
      shown: me.isAdmin || me.can.manageSettings,
    },
    {
      to: "/admin/settings",
      label: t("Settings"),
      icon: <Settings aria-hidden />,
      shown: me.isAdmin || me.can.manageSettings,
    },
    {
      to: "/admin/subscriptions",
      label: t("Subscriptions"),
      icon: <Mail aria-hidden />,
      shown: me.isAdmin,
    },
    {
      to: "/admin/public-links",
      label: t("Public links"),
      icon: <Link2 aria-hidden />,
      shown: me.isAdmin,
    },
    {
      to: "/admin/agents",
      label: t("Agents"),
      icon: <Bot aria-hidden />,
      shown: me.isAdmin,
    },
    {
      to: "/admin/activity",
      label: t("Activity"),
      icon: <History aria-hidden />,
      shown: me.isAdmin,
    },
  ] as const;
}

/** The areas a person may administer, in that order: Admin opens on the first. */
export const shownAreas = (me: Me) => adminAreas(me).filter((area) => area.shown);

/** Admin's own sidebar: the way back first, then the areas the person may administer. */
export function AdminSidebar() {
  const me = useMe();
  return (
    <>
      <div className="app-sidebar__scroll">
        <div className="app-sidebar__top">
          <span className="app-admin-mark">
            <ShieldCheck aria-hidden />
            <span>{t("Admin")}</span>
          </span>
        </div>
        <NavItem to="/" icon={<ArrowLeft aria-hidden />} label={t("Exit admin")} />
        <nav aria-label={t("Admin")} className="app-nav">
          {shownAreas(me).map((area) => (
            <NavItem key={area.to} to={area.to} icon={area.icon} label={area.label} />
          ))}
        </nav>
      </div>
      <div className="app-sidebar__footer">
        <UserMenu />
      </div>
    </>
  );
}
