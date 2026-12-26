import { authRoutes } from "@novi/core";
import { useEffect, useState } from "react";
import { call } from "../../api/index.ts";
import type { Submit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { goAway } from "./away.ts";

/**
 * Starting a sign-in through a provider the browser goes to, as a
 * submission of the page's (`submit`), which has one at a time whatever
 * way to sign in it is. Once the server has said where to go, the browser
 * is on its way (`leaving`) and nothing else starts. Coming back to the
 * page from the browser's history lets the person start again. `next` is
 * the path of this site to come back to once signed in.
 */
export function useStartProvider(submit: Submit, next: string | undefined) {
  /** The provider the browser is on its way to. */
  const [leaving, setLeaving] = useState<string | null>(null);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(null);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const go = (id: string) => {
    if (leaving !== null) return;
    void submit.run(
      (attempt) =>
        call(
          authRoutes.startProvider,
          { params: { id }, body: next === undefined ? {} : { next } },
          { signal: attempt.signal },
        ).then(({ redirectUrl }) => {
          if (attempt.current() && !goAway(redirectUrl)) {
            throw new Error(
              t("This way of signing in is not set up correctly. Tell an administrator."),
            );
          }
        }),
      { done: () => setLeaving(id) },
    );
  };
  return { go, leaving };
}
