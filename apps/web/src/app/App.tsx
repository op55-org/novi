import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { onSessionEnded } from "../api/index.ts";
import { createQueryClient } from "../api/queries.ts";
import { safeNext } from "../features/auth/next.ts";
import { forgetSession } from "../features/auth/session.ts";
import { ToastProvider, TooltipProvider } from "../ui/index.ts";
import { createAppRouter } from "./router.tsx";

const queryClient = createQueryClient();
const router = createAppRouter(queryClient);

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

/** The app: its query cache, tooltips, toasts, and the router. */
export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
