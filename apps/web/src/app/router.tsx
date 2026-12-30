import {
  connectRequestSchema,
  dashboardRoutes,
  parameterValuesSchema,
  questionRoutes,
  type SignInFailure,
  signInFailureSchema,
} from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  parseSearchWith,
  type RouterHistory,
  redirect,
  type SearchSchemaInput,
} from "@tanstack/react-router";
import { apiQuery, meQuery } from "../api/index.ts";
import { AccountPage } from "../features/account/AccountPage.tsx";
import { AuthLayout } from "../features/auth/AuthLayout.tsx";
import { LinkPage } from "../features/auth/LinkPage.tsx";
import { safeNext } from "../features/auth/next.ts";
import { SetupPage } from "../features/auth/SetupPage.tsx";
import { SignInPage } from "../features/auth/SignInPage.tsx";
import { CollectionPage } from "../features/collections/CollectionPage.tsx";
import { TrashPage } from "../features/collections/TrashPage.tsx";
import { DashboardsPage } from "../features/home/DashboardsPage.tsx";
import { HomePage } from "../features/home/HomePage.tsx";
import { guardDocument, guardSignedIn, guardSignedOut } from "./guard.ts";
import type { KeptWork } from "./keep.ts";
import { NotFoundPage } from "./NotFound.tsx";
import { RootError, RouteError } from "./RouteError.tsx";
import { askOnEntering, readAhead, stopReadingAhead } from "./readAhead.ts";
import { parseExactJson } from "./search.ts";
import type { Session } from "./session.ts";
import { AdminLayout } from "./shell/AdminLayout.tsx";
import { shownAreas } from "./shell/AdminSidebar.tsx";
import { Shell, ShellPending } from "./shell/Shell.tsx";

/**
 * The app's pages (docs/architecture.md, "Web app"). Pages that need a
 * signed-in person are under `app`, whose guard sends everyone else to
 * setup or sign-in and back.
 */

export interface RouterContext {
  /** The cache of this session's answers. */
  queryClient: QueryClient;
  /** Work kept in this tab while its page is left (see `keep.ts`). */
  keep: KeptWork;
  /** Who the page holds things for, and starting clean when that changes (see `session.ts`). */
  session: Session;
  /** The path the browser loaded this document at, whatever the address says since. */
  loadedAt: string;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  beforeLoad: ({ context, location, preload }) => guardDocument(context, location, preload),
  component: Outlet,
  errorComponent: RootError,
  notFoundComponent: () => <NotFoundPage standalone />,
});

// -- Signing in --------------------------------------------------------------

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "setup",
  component: SetupPage,
});

const authRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "auth",
  component: AuthLayout,
});

/** A sign-in failure the server names in the address, or undefined for anything else. */
const signInFailureOf = (failed: unknown): SignInFailure | undefined => {
  const parsed = signInFailureSchema.safeParse(failed);
  return parsed.success ? parsed.data : undefined;
};

const signInRoute = createRoute({
  getParentRoute: () => authRoute,
  path: "sign-in",
  validateSearch: (
    search: { next?: string; failed?: string; provider?: string } & SearchSchemaInput,
  ) => ({
    next: safeNext(search.next),
    // Why a sign-in through a provider came back here; anything else in the address is no answer.
    failed: signInFailureOf(search.failed),
    provider: idSearch(search.provider),
  }),
  beforeLoad: ({ context, search }) => guardSignedOut(context, search.next),
  component: SignInPage,
});

const invitationRoute = createRoute({
  getParentRoute: () => authRoute,
  path: "invitation",
  component: () => <LinkPage kind="invitation" />,
});

const resetRoute = createRoute({
  getParentRoute: () => authRoute,
  path: "reset-password",
  component: () => <LinkPage kind="password-reset" />,
});

// -- The app -----------------------------------------------------------------

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: ({ context, location, cause }) => {
    if (cause !== "preload") stopReadingAhead(context.queryClient);
    return guardSignedIn(context, location.href);
  },
  component: Shell,
  errorComponent: RootError,
  pendingComponent: ShellPending,
  pendingMs: 200,
});

const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  component: HomePage,
});

const dashboardsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "dashboards",
  component: DashboardsPage,
});

// The browse and question pages are loaded when first opened: the builder,
// the query library, and the drawing code are not in the app's first bundle.
const browseRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "browse",
  component: lazyRouteComponent(() => import("../features/browse/BrowsePage.tsx"), "BrowsePage"),
});

const collectionRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "collection/$id",
  component: CollectionPage,
});

const trashRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "trash",
  component: TrashPage,
});

/** An unsaved question in the address: `q`, read by the question pages (see `features/questions/draft.ts`). */
const draftSearch = (q: unknown): string | undefined =>
  typeof q === "string" && q !== "" ? q : undefined;

/**
 * An id in the address's search, as the server makes them; anything else
 * is dropped. A new question's address has two: the dashboard it is built
 * for, which it goes back to, and the question of that dashboard's own
 * being changed.
 */
const idSearch = (id: unknown): string | undefined =>
  typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;

const uploadRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "upload",
  validateSearch: (search: { table?: string } & SearchSchemaInput) => ({
    table: idSearch(search.table),
  }),
  component: lazyRouteComponent(() => import("../features/uploads/UploadPage.tsx"), "UploadPage"),
});

const newQuestionRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "question/new",
  validateSearch: (
    search: {
      mode?: "sql";
      q?: string;
      dashboard?: string;
      owned?: string;
      collection?: string;
    } & SearchSchemaInput,
  ) => ({
    mode: search.mode === "sql" ? ("sql" as const) : undefined,
    q: draftSearch(search.q),
    dashboard: idSearch(search.dashboard),
    owned: search.dashboard === undefined ? undefined : idSearch(search.owned),
    collection: idSearch(search.collection),
  }),
  component: lazyRouteComponent(() => import("../features/questions/index.tsx"), "NewQuestionPage"),
});

const questionRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "question/$id",
  validateSearch: (
    search: { q?: string; "~values"?: unknown } & Record<string, unknown> & SearchSchemaInput,
  ): { q: string | undefined } & Record<string, unknown> => ({
    ...filterSearch(search),
    q: draftSearch(search.q),
    "~values": parameterValuesSchema.safeParse(search["~values"]).data,
  }),
  loader: ({ params, ...opening }) =>
    askOnEntering(opening, apiQuery(questionRoutes.get, { params: { id: params.id } })),
  component: lazyRouteComponent(
    () => import("../features/questions/index.tsx"),
    "SavedQuestionPage",
  ),
});

/**
 * What an address may hold for the filters of a dashboard, by slug, with the
 * tab shown and the auto-refresh interval (see `features/dashboards/filters.ts`),
 * and for the variables of a SQL question. Values are kept as the address
 * has them; the page reads each for its filter.
 */
const filterSearch = (search: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(search).filter(
      ([, value]) =>
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        (Array.isArray(value) &&
          value.every((item) => typeof item === "string" || typeof item === "number")),
    ),
  );

// The dashboard page, its editor, and the grid library are loaded when a dashboard is first opened.
const dashboardRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "dashboard/$id",
  validateSearch: (search: Record<string, unknown> & SearchSchemaInput) => ({
    ...filterSearch(search),
    ...(search["~values"]
      ? { "~values": parameterValuesSchema.safeParse(search["~values"]).data }
      : {}),
  }),
  loader: ({ params, ...opening }) =>
    readAhead(opening, apiQuery(dashboardRoutes.get, { params: { id: params.id } })),
  component: lazyRouteComponent(() => import("../features/dashboards/index.tsx"), "DashboardPage"),
});

/** Where an agent's draft opens: the question page or the dashboard's editor takes it. */
const draftRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "drafts/$id",
  validateSearch: (search: Record<string, unknown> & SearchSchemaInput) => filterSearch(search),
  component: lazyRouteComponent(() => import("../features/drafts/DraftPage.tsx"), "DraftPage"),
});

const accountRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "account",
  validateSearch: (search: { token?: string } & SearchSchemaInput) => ({
    // Back from signing in again to make a token: the New token dialog opens.
    token: search.token === "new" ? ("new" as const) : undefined,
  }),
  component: AccountPage,
});

const adminRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "admin",
  component: AdminLayout,
});

/** Admin opens on the first area the person may administer; `AdminLayout` refuses who may none. */
const adminHomeRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/",
  beforeLoad: ({ context }) => {
    const me = context.queryClient.getQueryData(meQuery().queryKey);
    const [first] = me ? shownAreas(me) : [];
    if (first) throw redirect({ to: first.to, replace: true });
  },
});

/** The data administration screens, loaded when one of their routes is opened. */
const datasources = () => import("../features/admin/datasources/index.ts");
const dataModel = () => import("../features/admin/data-model/index.ts");

const adminDatasourcesRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "datasources",
  component: lazyRouteComponent(datasources, "DatasourcesPage"),
});

const adminNewDatasourceRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "datasources/new",
  validateSearch: (search: { engine?: string } & SearchSchemaInput) => ({
    engine: typeof search.engine === "string" ? search.engine : undefined,
  }),
  component: lazyRouteComponent(datasources, "NewDatasourcePage"),
});

/**
 * A page that holds what was typed, chosen, or asked for of one thing starts
 * again for another: the router would otherwise keep it from one address of
 * the route to the next.
 */
const ofOneThing = ({ params }: { params: { id: string } }) => params.id;

const adminDatasourceRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "datasources/$id",
  remountDeps: ofOneThing,
  component: lazyRouteComponent(datasources, "DatasourcePage"),
});

const adminDataModelRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "data-model",
  component: lazyRouteComponent(dataModel, "DataModelSourcesPage"),
});

/** One source's data model: what is not saved yet lives here, above the table shown. */
const adminSourceModelRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "data-model/$datasourceId",
  component: lazyRouteComponent(dataModel, "DataModelSource"),
});

const adminSourceModelIndexRoute = createRoute({
  getParentRoute: () => adminSourceModelRoute,
  path: "/",
  component: lazyRouteComponent(dataModel, "DataModelPage"),
});

const adminTableModelRoute = createRoute({
  getParentRoute: () => adminSourceModelRoute,
  path: "$tableId",
  component: lazyRouteComponent(dataModel, "DataModelPage"),
});

/** The people, groups, permissions, and settings screens, loaded when one of their routes is opened. */
const people = () => import("../features/admin/people/index.ts");
const groups = () => import("../features/admin/groups/index.ts");
const permissions = () => import("../features/admin/permissions/index.ts");
const settings = () => import("../features/admin/settings/index.ts");

const adminPeopleRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "people",
  component: lazyRouteComponent(people, "PeoplePage"),
});

const adminPersonRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "people/$id",
  remountDeps: ofOneThing,
  component: lazyRouteComponent(people, "PersonPage"),
});

const adminGroupsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "groups",
  component: lazyRouteComponent(groups, "GroupsPage"),
});

const adminGroupRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "groups/$id",
  remountDeps: ofOneThing,
  component: lazyRouteComponent(groups, "GroupPage"),
});

const adminPermissionsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "permissions",
  validateSearch: (search: { source?: string } & SearchSchemaInput) => ({
    source: idSearch(search.source),
  }),
  component: lazyRouteComponent(permissions, "DataPermissionsPage"),
});

const adminCollectionPermissionsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "permissions/collections",
  component: lazyRouteComponent(permissions, "CollectionPermissionsPage"),
});

const adminAccessRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "permissions/access",
  validateSearch: (search: { person?: string; source?: string } & SearchSchemaInput) => ({
    person: idSearch(search.person),
    source: idSearch(search.source),
  }),
  component: lazyRouteComponent(permissions, "AccessPage"),
});

/** The sign-in screens, loaded when one of their routes is opened. */
const signIn = () => import("../features/admin/sign-in/index.ts");

const adminSignInRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "sign-in",
  component: lazyRouteComponent(signIn, "ProvidersPage"),
});

const adminNewSignInProviderRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "sign-in/new",
  validateSearch: (search: { type?: string } & SearchSchemaInput) => ({
    type:
      typeof search.type === "string" && /^[a-z0-9-]{1,64}$/.test(search.type)
        ? search.type
        : undefined,
  }),
  component: lazyRouteComponent(signIn, "NewProviderPage"),
});

const adminSignInProviderRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "sign-in/$id",
  remountDeps: ofOneThing,
  validateSearch: (search: { "trial-failed"?: string } & SearchSchemaInput) => ({
    // Why a trial came back without the provider's answer; anything else is no answer.
    "trial-failed": signInFailureOf(search["trial-failed"]),
  }),
  component: lazyRouteComponent(signIn, "ProviderPage"),
});

const adminSettingsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "settings",
  component: lazyRouteComponent(settings, "SettingsPage"),
});

const unsubscribeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "unsubscribe",
  component: lazyRouteComponent(
    () => import("../features/subscriptions/Unsubscribe.tsx"),
    "Unsubscribe",
  ),
});
/**
 * Where an app that asks to connect sends its person: a page of its own,
 * beside the sign-in pages, with none of the app around the question. The
 * app's request stays in the address through a sign-in.
 */
const connectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "connect",
  validateSearch: (search: { request?: string } & SearchSchemaInput) => ({
    request: connectRequestSchema.safeParse(search.request).data,
  }),
  beforeLoad: ({ context, location }) => guardSignedIn(context, location.href),
  component: lazyRouteComponent(() => import("../features/connect/ConnectPage.tsx"), "ConnectPage"),
});
const deliveryRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "subscriptions",
  component: lazyRouteComponent(
    () => import("../features/subscriptions/Admin.tsx"),
    "DeliveryPage",
  ),
});

const adminPublicLinksRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "public-links",
  component: lazyRouteComponent(
    () => import("../features/admin/public-links/PublicLinksPage.tsx"),
    "PublicLinksPage",
  ),
});

const adminAgentsRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "agents",
  component: lazyRouteComponent(() => import("../features/admin/agents/index.ts"), "AgentsPage"),
});

const adminActivityRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "activity",
  validateSearch: (search: { person?: string; kind?: string } & SearchSchemaInput) => ({
    person: idSearch(search.person),
    kind:
      typeof search.kind === "string" && /^[a-z][a-z.-]{0,63}$/.test(search.kind)
        ? search.kind
        : undefined,
  }),
  component: lazyRouteComponent(
    () => import("../features/admin/activity/index.ts"),
    "ActivityPage",
  ),
});

/** Any other path, shown inside the app so the way back is at hand. */
const appNotFoundRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "$",
  component: () => <NotFoundPage />,
});

// -- Development --------------------------------------------------------------

/**
 * Every component in every state, at `/dev/ui`, and every visualization on
 * sample results, at `/dev/visualizations`. Only in development builds:
 * in a production build the condition is false and the bundler leaves the
 * gallery out entirely.
 */
const devRoutes = import.meta.env.DEV
  ? [
      createRoute({
        getParentRoute: () => rootRoute,
        path: "dev/ui",
        component: lazyRouteComponent(
          () => import("../features/dev/GalleryPage.tsx"),
          "GalleryPage",
        ),
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "dev/visualizations",
        component: lazyRouteComponent(
          () => import("../features/dev/VisualizationGalleryPage.tsx"),
          "VisualizationGalleryPage",
        ),
      }),
    ]
  : [];

const routeTree = rootRoute.addChildren([
  unsubscribeRoute,
  connectRoute,
  setupRoute,
  authRoute.addChildren([signInRoute, invitationRoute, resetRoute]),
  appRoute.addChildren([
    homeRoute,
    dashboardsRoute,
    browseRoute,
    uploadRoute,
    collectionRoute,
    trashRoute,
    newQuestionRoute,
    questionRoute,
    dashboardRoute,
    draftRoute,
    accountRoute,
    adminRoute.addChildren([
      adminHomeRoute,
      adminDatasourcesRoute,
      adminNewDatasourceRoute,
      adminDatasourceRoute,
      adminDataModelRoute,
      adminSourceModelRoute.addChildren([adminSourceModelIndexRoute, adminTableModelRoute]),
      adminPeopleRoute,
      adminPersonRoute,
      adminGroupsRoute,
      adminGroupRoute,
      adminPermissionsRoute,
      adminCollectionPermissionsRoute,
      adminAccessRoute,
      adminSignInRoute,
      adminNewSignInProviderRoute,
      adminSignInProviderRoute,
      adminSettingsRoute,
      adminAgentsRoute,
      deliveryRoute,
      adminPublicLinksRoute,
      adminActivityRoute,
    ]),
    appNotFoundRoute,
  ]),
  ...devRoutes,
]);

/**
 * A session's router (see `create.tsx`, which makes one each time the page
 * starts clean, over the tab's one history).
 */
export function createAppRouter(context: RouterContext, history: RouterHistory) {
  return createRouter({
    routeTree,
    context,
    history,
    // TanStack Query decides when data is fresh; the router keeps no cache of its own.
    defaultPreloadStaleTime: 0,
    defaultErrorComponent: RouteError,
    scrollRestoration: true,
    parseSearch: parseSearchWith(parseExactJson),
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
