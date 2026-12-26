import "./Shell.css";
import "../../features/collections/collections.css";
import { collectionRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { Outlet, useMatchRoute, useNavigate, useRouterState } from "@tanstack/react-router";
import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { NewCollectionDialog } from "../../features/collections/dialogs.tsx";
import { collectionIdFromParam, collectionParam } from "../../features/collections/items.tsx";
import { NewDashboardDialog } from "../../features/dashboards/NewDashboardDialog.tsx";
import { t } from "../../i18n/index.ts";
import {
  IconButton,
  Skeleton,
  SkeletonText,
  useCommandPaletteShortcut,
  useEscape,
  useReturnFocus,
  useToast,
} from "../../ui/index.ts";
import { NARROW, PHONE, useMediaQuery } from "../media.ts";
import { AdminSidebar } from "./AdminSidebar.tsx";
import { ShellContext, type ShellContextValue } from "./context.ts";
import { Header } from "./Header.tsx";
import { useKeyboard } from "./keyboard.ts";
import { SearchPalette } from "./SearchPalette.tsx";
import { Sidebar } from "./Sidebar.tsx";

/** The app around every page for a signed-in person. */
export function Shell() {
  const me = useMe();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const matchRoute = useMatchRoute();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const admin = pathname === "/admin" || pathname.startsWith("/admin/");
  const narrow = useMediaQuery(NARROW);
  const phone = useMediaQuery(PHONE);

  const [crumbsTarget, setCrumbsTarget] = useState<HTMLElement | null>(null);
  const [uploadStart, setUploadStart] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const returnFromDrawer = useReturnFocus(drawerOpen && phone);
  const drawer = useEscape(() => setDrawerOpen(false));
  const [creating, setCreating] = useState<{
    kind: "collection" | "dashboard";
    in: string | null;
  } | null>(null);
  useCommandPaletteShortcut(setSearchOpen);

  // Where something new goes by default: the collection being viewed, if the
  // person may add to it, else their own.
  const viewing = matchRoute({ to: "/collection/$id", fuzzy: false });
  const viewedPlace = useCallback(() => {
    if (!viewing) return undefined;
    const id = collectionIdFromParam(viewing.id);
    const collection = queryClient.getQueryData(
      apiQuery(collectionRoutes.get, { params: { id } }).queryKey,
    );
    return collection?.actions.edit ? id : undefined;
  }, [viewing, queryClient]);
  const defaultPlace = useCallback(
    () => viewedPlace() ?? me.user.personalCollectionId,
    [viewedPlace, me],
  );

  const main = useRef<HTMLElement>(null);
  // The phone's menu holds focus until it is gone. Closed by going somewhere, it hands focus to
  // the page; by the person, to the button that opened it.
  const wentFromDrawer = useRef(false);
  const keyboard = useKeyboard(main, () => {
    wentFromDrawer.current = drawerOpen && phone;
    setDrawerOpen(false);
  });

  const value = useMemo<ShellContextValue>(
    () => ({
      crumbsTarget,
      keyboard,
      collapsed: narrow && !phone,
      uploadStart,
      newUpload: () => {
        setDrawerOpen(false);
        setUploadStart((n) => n + 1);
        void navigate({ to: "/upload", search: {} });
      },
      openSearch: () => setSearchOpen(true),
      newCollection: (parentId) =>
        setCreating({ kind: "collection", in: parentId ?? defaultPlace() }),
      newDashboard: (collectionId) =>
        setCreating({ kind: "dashboard", in: collectionId ?? defaultPlace() }),
      newQuestion: ({ mode, q, collectionId } = {}) =>
        void navigate({
          to: "/question/new",
          search: { mode, q, collection: collectionId ?? viewedPlace() },
        }),
    }),
    [crumbsTarget, keyboard, narrow, phone, defaultPlace, viewedPlace, navigate, uploadStart],
  );

  const sidebar = admin ? <AdminSidebar /> : <Sidebar />;

  return (
    <ShellContext.Provider value={value}>
      <a href="#main" className="app-skip">
        {t("Skip to content")}
      </a>
      <div className="app-shell" data-mode={admin ? "admin" : "app"}>
        <aside className="app-sidebar" aria-label={admin ? t("Admin") : t("Sidebar")}>
          {phone ? null : sidebar}
        </aside>
        <div className="app-main">
          <Header
            crumbsRef={setCrumbsTarget}
            onOpenMenu={() => setDrawerOpen(true)}
            onOpenSearch={() => setSearchOpen(true)}
          />
          <main id="main" ref={main} tabIndex={-1} className="app-content">
            <Outlet />
          </main>
        </div>
      </div>

      <DialogPrimitive.Root open={drawerOpen && phone} onOpenChange={setDrawerOpen}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="ui-dialog__overlay" />
          <DialogPrimitive.Content
            ref={drawer}
            className="app-drawer"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              if (!wentFromDrawer.current) return returnFromDrawer(event);
              wentFromDrawer.current = false;
              event.preventDefault();
              main.current?.focus({ preventScroll: true });
            }}
            // Start on the drawer itself, not its close button, whose tooltip would open.
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              (event.currentTarget as HTMLElement | null)?.focus();
            }}
          >
            <DialogPrimitive.Title className="visually-hidden">{t("Menu")}</DialogPrimitive.Title>
            <ShellContext.Provider value={{ ...value, collapsed: false }}>
              <div
                className="app-sidebar__top"
                style={{ padding: "var(--space-2) var(--space-2) 0", justifyContent: "flex-end" }}
              >
                <DialogPrimitive.Close asChild>
                  <IconButton label={t("Close menu")} icon={<X />} />
                </DialogPrimitive.Close>
              </div>
              {sidebar}
            </ShellContext.Provider>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <SearchPalette open={searchOpen} onOpenChange={setSearchOpen} />

      <NewCollectionDialog
        open={creating?.kind === "collection"}
        onOpenChange={(open) => (open ? undefined : setCreating(null))}
        parentId={creating?.in ?? null}
        onCreated={(collection) => {
          toast({ tone: "success", title: t("Created “{name}”", { name: collection.name }) });
          void navigate({ to: "/collection/$id", params: { id: collectionParam(collection.id) } });
        }}
      />
      <NewDashboardDialog
        open={creating?.kind === "dashboard"}
        onOpenChange={(open) => (open ? undefined : setCreating(null))}
        collectionId={creating?.in ?? null}
        onCreated={(dashboard) => {
          toast({ tone: "success", title: t("Created “{name}”", { name: dashboard.name }) });
          void navigate({ to: "/dashboard/$id", params: { id: dashboard.id } });
        }}
      />
    </ShellContext.Provider>
  );
}

/** The shell's shape while the person is being loaded, shown after a short wait. */
export function ShellPending() {
  return (
    <div className="app-shell app-pending" role="status" aria-busy="true">
      <span className="visually-hidden">{t("Loading")}</span>
      <aside className="app-sidebar" aria-hidden>
        <div className="app-sidebar__scroll">
          <Skeleton width={96} height={28} />
          <Skeleton height={32} radius="control" />
          <SkeletonText lines={3} />
        </div>
      </aside>
      <div className="app-main" aria-hidden>
        <div className="app-header">
          <Skeleton width={180} />
        </div>
        <div className="app-page">
          <Skeleton width={240} height={28} />
          <div style={{ height: 24 }} />
          <SkeletonText lines={4} />
        </div>
      </div>
    </div>
  );
}
