import { searchRoutes } from "@novi/core";
import { tableNames } from "@novi/query";
import { useNavigate } from "@tanstack/react-router";
import {
  ChartColumnBig,
  Database,
  FolderPlus,
  House,
  LayoutDashboard,
  Monitor,
  Moon,
  Settings,
  SquareCode,
  Sun,
  Table2,
  Trash2,
  UserRound,
} from "lucide-react";
import { useMemo, useRef } from "react";
import { call, searchWords, useMe } from "../../api/index.ts";
import {
  collectionName,
  collectionParam,
  itemKindIcon,
  lineUnder,
} from "../../features/collections/items.tsx";
import { rememberTable } from "../../features/questions/recent.ts";
import { newQuestionSearch } from "../../features/questions/start.ts";
import { t } from "../../i18n/index.ts";
import { type Command, CommandPalette, type CommandSearch } from "../../ui/index.ts";
import { useCanBuildQuestions } from "../building.ts";
import { useCanWriteSql } from "../sql.ts";
import { setThemePreference } from "../theme.ts";
import { useShell } from "./context.ts";
import { canAdminister } from "./Sidebar.tsx";

/** How many of each kind of thing a search lists. */
const FOUND = 8;

/**
 * The first things a search finds. A part may hold nothing while more
 * remain: it is read on until there are some, or the end.
 */
async function firstFound<T>(
  read: (cursor: { cursor?: string }) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  let cursor: { cursor?: string } = {};
  for (;;) {
    const part = await read(cursor);
    if (part.items.length > 0 || part.nextCursor === null) return part.items.slice(0, FOUND);
    cursor = { cursor: part.nextCursor };
  }
}

/**
 * The command palette of the app: places, things to create, the theme, and
 * search over content and over the tables a question may be started on.
 */
export function SearchPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const me = useMe();
  const shell = useShell();
  const builds = useCanBuildQuestions();
  const sql = useCanWriteSql();

  const commands = useMemo<Command[]>(() => {
    const go = t("Go to");
    const create = t("Create");
    const list: Command[] = [
      {
        id: "home",
        group: go,
        label: t("Home"),
        icon: <House aria-hidden />,
        run: () => void navigate({ to: "/" }),
      },
      {
        id: "browse",
        group: go,
        label: t("Browse data"),
        icon: <Database aria-hidden />,
        keywords: t("tables data sources"),
        run: () => void navigate({ to: "/browse" }),
      },
      {
        id: "my-items",
        group: go,
        label: t("My items"),
        icon: <UserRound aria-hidden />,
        keywords: t("personal collection"),
        run: () =>
          void navigate({ to: "/collection/$id", params: { id: me.user.personalCollectionId } }),
      },
      {
        id: "trash",
        group: go,
        label: t("Trash"),
        icon: <Trash2 aria-hidden />,
        run: () => void navigate({ to: "/trash" }),
      },
      {
        id: "account",
        group: go,
        label: t("Account"),
        icon: <UserRound aria-hidden />,
        keywords: t("password name profile"),
        run: () => void navigate({ to: "/account" }),
      },
    ];
    if (canAdminister(me)) {
      list.push({
        id: "admin",
        group: go,
        label: t("Admin"),
        icon: <Settings aria-hidden />,
        keywords: t("settings people permissions"),
        run: () => void navigate({ to: "/admin" }),
      });
    }
    list.push(
      ...(builds
        ? [
            {
              id: "new-question",
              group: create,
              label: t("New question"),
              icon: <ChartColumnBig aria-hidden />,
              run: () => shell.newQuestion(),
            },
          ]
        : []),
      ...(sql
        ? [
            {
              id: "new-sql",
              group: create,
              label: t("New SQL query"),
              icon: <SquareCode aria-hidden />,
              run: () => shell.newQuestion({ mode: "sql" }),
            },
          ]
        : []),
      {
        id: "new-dashboard",
        group: create,
        label: t("New dashboard"),
        icon: <LayoutDashboard aria-hidden />,
        run: () => shell.newDashboard(),
      },
      {
        id: "new-collection",
        group: create,
        label: t("New collection"),
        icon: <FolderPlus aria-hidden />,
        run: () => shell.newCollection(),
      },
      {
        id: "theme-light",
        group: t("Theme"),
        label: t("Use the light theme"),
        icon: <Sun aria-hidden />,
        run: () => setThemePreference("light"),
      },
      {
        id: "theme-dark",
        group: t("Theme"),
        label: t("Use the dark theme"),
        icon: <Moon aria-hidden />,
        run: () => setThemePreference("dark"),
      },
      {
        id: "theme-system",
        group: t("Theme"),
        label: t("Use the system's theme"),
        icon: <Monitor aria-hidden />,
        run: () => setThemePreference("system"),
      },
    );
    return list;
  }, [navigate, me, shell, builds, sql]);

  // The shell's commands change with the page beneath; the searches stay the same, so what was
  // found is not looked for again.
  const start = useRef(shell.newQuestion);
  start.current = shell.newQuestion;
  const searches = useMemo<CommandSearch[]>(
    () => [
      async (text, signal) => {
        const items = await firstFound(async (cursor) => {
          const part = await call(
            searchRoutes.search,
            { query: { q: searchWords(text), limit: FOUND, ...cursor } },
            { signal },
          );
          return { items: part.items, nextCursor: part.nextCursor };
        });
        return items.map((item) => ({
          id: `${item.type}:${item.id}`,
          group: t("Found"),
          label: item.type === "collection" ? collectionName(item, me) : item.name,
          description: lineUnder(item, me, text),
          icon: itemKindIcon(item.type),
          run: () => {
            if (item.type === "collection")
              void navigate({ to: "/collection/$id", params: { id: collectionParam(item.id) } });
            else if (item.type === "dashboard")
              void navigate({ to: "/dashboard/$id", params: { id: item.id } });
            else void navigate({ to: "/question/$id", params: { id: item.id } });
          },
        }));
      },
      async (text, signal) => {
        const tables = await firstFound(async (cursor) => {
          const part = await call(
            searchRoutes.tables,
            { query: { q: searchWords(text), limit: FOUND, ...cursor } },
            { signal },
          );
          return { items: part.tables, nextCursor: part.nextCursor };
        });
        const named = tableNames(tables, {
          sources: tables.map((table) => ({ id: table.datasourceId, name: table.datasourceName })),
        });
        return tables.map((table) => ({
          id: `table:${table.id}`,
          group: t("Tables"),
          label: table.displayName,
          description: named(table).detail ?? table.datasourceName,
          icon: <Table2 aria-hidden />,
          run: () => {
            rememberTable({
              datasourceId: table.datasourceId,
              schema: table.schema,
              table: table.name,
            });
            start.current(newQuestionSearch(table.datasourceId, table));
          },
        }));
      },
    ],
    [navigate, me],
  );

  return (
    <CommandPalette
      open={open}
      onOpenChange={onOpenChange}
      commands={commands}
      searches={searches}
      placeholder={t("Search, or type a command")}
    />
  );
}
