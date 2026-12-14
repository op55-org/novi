import { useNavigate } from "@tanstack/react-router";
import {
  ChartColumnBig,
  ChevronDown,
  FileUp,
  FolderPlus,
  LayoutDashboard,
  Plus,
  SquareCode,
} from "lucide-react";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, Menu, type MenuEntry, Tooltip } from "../../ui/index.ts";
import { useCanWriteSql } from "../sql.ts";
import { useShell } from "./context.ts";

/**
 * The one filled button in the sidebar: a question, a SQL query (for
 * someone who may write SQL on a data source), a dashboard, or a
 * collection.
 */
export function NewMenu() {
  const navigate = useNavigate();
  const me = useMe();
  const shell = useShell();
  const sql = useCanWriteSql();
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
        ...(me.can.uploadFiles
          ? [
              {
                label: t("Upload a file"),
                icon: <FileUp aria-hidden />,
                onSelect: () => void navigate({ to: "/upload", search: {} }),
              },
            ]
          : []),
        ...(sql
          ? [
              {
                label: t("SQL query"),
                icon: <SquareCode aria-hidden />,
                onSelect: () => void navigate({ to: "/question/new", search: { mode: "sql" } }),
              } satisfies MenuEntry,
            ]
          : []),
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
