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
import { useOffersQuestion } from "../building.ts";
import { useCanWriteSql } from "../sql.ts";
import { useShell } from "./context.ts";

/**
 * The one filled button in the sidebar: a question (unless there is no
 * data for them to build one on), a SQL query (for someone who may write SQL on a data
 * source), a dashboard, or a collection.
 */
export function NewMenu() {
  const me = useMe();
  const shell = useShell();
  const builds = useOffersQuestion();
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
        ...(builds
          ? [
              {
                label: t("Question"),
                icon: <ChartColumnBig aria-hidden />,
                onSelect: () => shell.newQuestion(),
              },
            ]
          : []),
        ...(me.can.uploadFiles
          ? [
              {
                label: t("Upload a file"),
                icon: <FileUp aria-hidden />,
                onSelect: shell.newUpload,
              },
            ]
          : []),
        ...(sql
          ? [
              {
                label: t("SQL query"),
                icon: <SquareCode aria-hidden />,
                onSelect: () => shell.newQuestion({ mode: "sql" }),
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
