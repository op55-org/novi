import { builtinVisualizations, createVisualizationRegistry } from "@novi/viz";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { onSessionEnded } from "../api/index.ts";
import { createQueryClient } from "../api/queries.ts";
import { safeNext } from "../features/auth/next.ts";
import { forgetSession } from "../features/auth/session.ts";
// The provider's own module, not the feature's index: what draws is loaded by the pages that draw.
import { VisualizationRegistryProvider } from "../features/visualization/registry.tsx";
import { ToastProvider, TooltipProvider } from "../ui/index.ts";
import { createAppRouter } from "./router.tsx";

const queryClient = createQueryClient();
const router = createAppRouter(queryClient);
// The visualizations this app offers: light definitions now, each one's code when it is first drawn.
const visualizations = createVisualizationRegistry(builtinVisualizations());

// A request found the session over (it expired, or was ended elsewhere):
// go to sign-in, and come back here afterwards. Leave the page before
// forgetting its data, so it does not ask again without a session.
onSessionEnded(() => {
  const location = router.state.location;
  if (location.pathname.startsWith("/auth/") || location.pathname === "/setup") return;
  void router
    .navigate({ to: "/auth/sign-in", search: { next: safeNext(location.href) } })
    .then(() => forgetSession(queryClient));
});

/** The app: its query cache, its visualizations, tooltips, toasts, and the router. */
export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <VisualizationRegistryProvider registry={visualizations}>
        <TooltipProvider>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </TooltipProvider>
      </VisualizationRegistryProvider>
    </QueryClientProvider>
  );
}
