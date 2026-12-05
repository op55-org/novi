import { useNavigate } from "@tanstack/react-router";
import { ChevronsUpDown, LogOut, Monitor, Moon, Sun, UserRound } from "lucide-react";
import { useMe } from "../../api/index.ts";
import { useSignOut } from "../../features/auth/session.ts";
import { t } from "../../i18n/index.ts";
import { Avatar, Menu, Tooltip, useToast } from "../../ui/index.ts";
import { type ThemePreference, useThemePreference } from "../theme.ts";
import { useMaybeShell } from "./context.ts";

/** The theme choices, as menus and settings list them. */
export function themeOptions() {
  return [
    { value: "light", label: t("Light"), icon: <Sun aria-hidden /> },
    { value: "dark", label: t("Dark"), icon: <Moon aria-hidden /> },
    { value: "system", label: t("Same as system"), icon: <Monitor aria-hidden /> },
  ];
}

/** Who is signed in, with their account, the theme, and Sign out. */
export function UserMenu() {
  const me = useMe();
  const navigate = useNavigate();
  const signOut = useSignOut();
  const toast = useToast();
  const [theme, setTheme] = useThemePreference();
  const collapsed = useMaybeShell()?.collapsed ?? false;

  const trigger = (
    <button
      type="button"
      className="app-user"
      aria-label={t("Account menu for {name}", { name: me.user.name })}
    >
      <Avatar name={me.user.name} />
      <span className="app-user__names">
        <span className="app-user__name">{me.user.name}</span>
        <span className="app-user__email">{me.user.email}</span>
      </span>
      <ChevronsUpDown aria-hidden />
    </button>
  );

  return (
    <Menu
      side="top"
      align="start"
      trigger={
        collapsed ? (
          <Tooltip content={me.user.name} side="right">
            {trigger}
          </Tooltip>
        ) : (
          trigger
        )
      }
      header={
        <div className="app-menu-person">
          <span>{me.user.name}</span>
          <span>{me.user.email}</span>
        </div>
      }
      entries={[
        { kind: "separator" },
        {
          label: t("Account"),
          icon: <UserRound aria-hidden />,
          onSelect: () => void navigate({ to: "/account" }),
        },
        { kind: "separator" },
        { kind: "label", label: t("Theme") },
        {
          kind: "radio",
          label: t("Theme"),
          value: theme,
          onValueChange: (value) => setTheme(value as ThemePreference),
          options: themeOptions(),
        },
        { kind: "separator" },
        {
          label: t("Sign out"),
          icon: <LogOut aria-hidden />,
          onSelect: () => {
            signOut().catch((error: unknown) =>
              toast({
                tone: "error",
                title: t("Novi could not sign you out"),
                description: error instanceof Error ? error.message : undefined,
              }),
            );
          },
        },
      ]}
    />
  );
}
