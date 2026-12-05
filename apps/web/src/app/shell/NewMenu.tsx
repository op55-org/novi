import { useNavigate } from "@tanstack/react-router";
import {
  ChartColumnBig,
  ChevronDown,
  FolderPlus,
  LayoutDashboard,
  Plus,
  SquareCode,
} from "lucide-react";
import { t } from "../../i18n/index.ts";
import { Button, Menu, Tooltip } from "../../ui/index.ts";
import { useShell } from "./context.ts";

/** The one filled button in the sidebar: a question, a SQL query, a dashboard, or a collection. */
export function NewMenu() {
  const navigate = useNavigate();
  const shell = useShell();
  const button = (
    <Button
      variant="primary"
      className="app-sidebar__new"
      icon={<Plus />}
      iconAfter={<ChevronDown />}
      aria-label={shell.collapsed ? t("New") : undefined}
    >
      {t("New")}
    </Button>
  );
  return (
    <Menu
      align="start"
      trigger={
        shell.collapsed ? (
          <Tooltip content={t("New")} side="right">
            {button}
          </Tooltip>
        ) : (
          button
        )
      }
      entries={[
        {
          label: t("Question"),
          icon: <ChartColumnBig aria-hidden />,
          onSelect: () => void navigate({ to: "/question/new", search: {} }),
        },
        {
          label: t("SQL query"),
          icon: <SquareCode aria-hidden />,
          onSelect: () => void navigate({ to: "/question/new", search: { mode: "sql" } }),
        },
        {
          label: t("Dashboard"),
          icon: <LayoutDashboard aria-hidden />,
          onSelect: () => shell.newDashboard(),
        },
        {
          label: t("Collection"),
          icon: <FolderPlus aria-hidden />,
          onSelect: () => shell.newCollection(),
        },
      ]}
    />
  );
}
