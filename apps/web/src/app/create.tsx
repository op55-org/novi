import { builtinFunctions, type FunctionRegistry } from "@novi/query";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationRegistry,
} from "@novi/viz";
import { QueryClientProvider } from "@tanstack/react-query";
import { createBrowserHistory, type RouterHistory, RouterProvider } from "@tanstack/react-router";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { endRequests, onSessionEnded } from "../api/index.ts";
import { createQueryClient } from "../api/queries.ts";
import { forgetRecentTables } from "../features/questions/recent.ts";
// The provider's own module, not the feature's index: what draws is loaded by the pages that draw.
import { VisualizationRegistryProvider } from "../features/visualization/registry.tsx";
import { SignedInProvider } from "../features/visualization/signedIn.tsx";
import { FunctionRegistryProvider } from "../functions.tsx";
import { leaveComposingKeys } from "../ui/composing.ts";
import { createToaster, ToastProvider, TooltipProvider } from "../ui/index.ts";
import { KeptWork } from "./keep.ts";
import { createAppRouter } from "./router.tsx";
import { Session } from "./session.ts";
import { browserTabs, type TabChannel } from "./tabs.ts";

export interface NoviAppOptions {
  /** Where the app reads and writes its address; the browser's by default. Tests pass a memory history. */
  history?: RouterHistory;
  /** Whether a failed read is tried again; tests turn it off so a failure shows at once. */
  retry?: boolean;
  /** The visualizations offered; the built-in ones by default. */
  visualizations?: VisualizationRegistry | undefined;
  /** The functions questions may call, as the server knows them too; Novi's own by default. */
  functions?: FunctionRegistry | undefined;
  /** How this tab hears the others; the browser's channel by default. */
  tabs?: TabChannel;
}

/** One running app: what a browser tab holds. */
export interface NoviAppInstance {
  session: Session;
  visualizations: VisualizationRegistry;
  functions: FunctionRegistry;
  toaster: ReturnType<typeof createToaster>;
  /** The current session's cache. */
  queryClient: () => ReturnType<typeof createQueryClient>;
  /** The current session's router. */
  router: () => ReturnType<typeof createAppRouter>;
  keep: () => KeptWork;
  /** Where the app is. */
  location: () => ReturnType<typeof createAppRouter>["state"]["location"];
  /** Stops listening to the API, the other tabs, and the keys (a test's tab closing). */
  close: () => void;
}

/**
 * Makes the app a tab runs: a session (see `session.ts`) whose cache and
 * router are made anew each time the page starts clean, over one history,
 * one store of kept work, one place for toasts, and the visualizations.
 */
export function createNoviApp(options: NoviAppOptions = {}): NoviAppInstance {
  const history = options.history ?? createBrowserHistory();
  const loadedAt = history.location.pathname;
  const keep = new KeptWork();
  const toaster = createToaster();
  // The visualizations this app offers: light definitions now, each one's code when it is first drawn.
  const visualizations =
    options.visualizations ?? createVisualizationRegistry(builtinVisualizations());
  const session = new Session({
    history,
    toaster,
    tabs: options.tabs ?? browserTabs(),
    endRequests: () => endRequests(),
    forget: ({ drafts }) => {
      if (drafts) keep.clear();
      forgetRecentTables();
    },
    claim: (person) => keep.claim(person),
    wait: (work) => keep.wait(work),
    start: (owner) => {
      const queryClient = createQueryClient();
      if (options.retry === false) {
        queryClient.setDefaultOptions({
          queries: { ...queryClient.getDefaultOptions().queries, retry: false },
        });
      }
      return {
        queryClient,
        router: createAppRouter({ queryClient, keep, session: owner, loadedAt }, history),
      };
    },
  });
  // A request found the session over: it expired, or was ended elsewhere.
  const stop = onSessionEnded(() => void session.ended());
  const stopLeaving = leaveComposingKeys(window);
  return {
    session,
    visualizations,
    functions: options.functions ?? builtinFunctions(),
    toaster,
    queryClient: () => session.view().queryClient,
    router: () => session.view().router,
    keep: () => keep,
    location: () => session.view().router.state.location,
    close: () => {
      stop();
      stopLeaving();
      session.close();
    },
  };
}

/**
 * The app: its visualizations and functions, tooltips, toasts, and the
 * current session's cache and router, drawn anew each time the page starts
 * clean.
 */
export function NoviApp({ app }: { app: NoviAppInstance }) {
  const view = useSyncExternalStore(app.session.subscribe, app.session.view);
  return (
    <SignedInProvider signedIn>
      <VisualizationRegistryProvider registry={app.visualizations}>
        <FunctionRegistryProvider registry={app.functions}>
          <TooltipProvider>
            <ToastProvider toaster={app.toaster}>
              {view.leaving ? (
                <Leaving onLeft={app.session.left} />
              ) : (
                <QueryClientProvider key={view.epoch} client={view.queryClient}>
                  <RouterProvider router={view.router} />
                </QueryClientProvider>
              )}
            </ToastProvider>
          </TooltipProvider>
        </FunctionRegistryProvider>
      </VisualizationRegistryProvider>
    </SignedInProvider>
  );
}

/** Nothing, between sessions; says so once it is drawn. */
function Leaving({ onLeft }: { onLeft: () => void }) {
  useLayoutEffect(onLeft, [onLeft]);
  return null;
}
