import { type Item, searchRoutes } from "@novi/core";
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
  Trash2,
  UserRound,
} from "lucide-react";
import { useCallback, useMemo } from "react";
import { call, searchWords, useMe } from "../../api/index.ts";
import { collectionParam, itemIcon, itemKind } from "../../features/collections/items.tsx";
import { t } from "../../i18n/index.ts";
import { type Command, CommandPalette } from "../../ui/index.ts";
import { useCanWriteSql } from "../sql.ts";
import { setThemePreference } from "../theme.ts";
import { useShell } from "./context.ts";
import { canAdminister } from "./Sidebar.tsx";

/** The command palette of the app: places, things to create, the theme, and search over content. */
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
      {
        id: "new-question",
        group: create,
        label: t("New question"),
        icon: <ChartColumnBig aria-hidden />,
        run: () => void navigate({ to: "/question/new", search: {} }),
      },
      ...(sql
        ? [
            {
              id: "new-sql",
              group: create,
              label: t("New SQL query"),
              icon: <SquareCode aria-hidden />,
              run: () => void navigate({ to: "/question/new", search: { mode: "sql" } }),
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
  }, [navigate, me, shell, sql]);

  const search = useCallback(
    async (text: string, signal: AbortSignal): Promise<Command[]> => {
      // A part may hold nothing while more remain: read on until there are some, or the end.
      const items: Item[] = [];
      let cursor: string | undefined;
      do {
        const part = await call(
          searchRoutes.search,
          { query: { q: searchWords(text), limit: 8, ...(cursor ? { cursor } : {}) } },
          { signal },
        );
        items.push(...part.items);
        cursor = part.nextCursor ?? undefined;
      } while (items.length === 0 && cursor !== undefined);
      return items.slice(0, 8).map((item) => ({
        id: `${item.type}:${item.id}`,
        group: t("Found"),
        label: item.name,
        description: item.description ?? itemKind(item.type),
        icon: itemIcon(item.type),
        run: () => {
          if (item.type === "collection")
            void navigate({ to: "/collection/$id", params: { id: collectionParam(item.id) } });
          else if (item.type === "dashboard")
            void navigate({ to: "/dashboard/$id", params: { id: item.id } });
          else void navigate({ to: "/question/$id", params: { id: item.id } });
        },
      }));
    },
    [navigate],
  );

  return (
    <CommandPalette
      open={open}
      onOpenChange={onOpenChange}
      commands={commands}
      search={search}
      placeholder={t("Search, or type a command")}
    />
  );
}
