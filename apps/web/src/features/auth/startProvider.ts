import { authRoutes } from "@novi/core";
import { useEffect, useState } from "react";
import { call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { goAway } from "./away.ts";

/**
 * Starting a sign-in through a provider: one at a time, and once the
 * server has said where to go, the browser is on its way and the button
 * stays working, so pressing it again starts nothing. Coming back to the
 * page from the browser's history lets the person start again. `next` is
 * the path of this site to come back to once signed in.
 */
export function useStartProvider(next: string | undefined) {
  const submit = useSubmit();
  const [leaving, setLeaving] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const [nowhere, setNowhere] = useState(false);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(null);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const go = (id: string) => {
    if (leaving !== null || submit.busy) return;
    setAsked(id);
    setNowhere(false);
    void submit.run(
      (attempt) =>
        call(
          authRoutes.startProvider,
          { params: { id }, body: next === undefined ? {} : { next } },
          { signal: attempt.signal },
        ),
      {
        done: ({ redirectUrl }) => {
          if (goAway(redirectUrl)) setLeaving(id);
          else setNowhere(true);
        },
      },
    );
  };
  return {
    go,
    going: leaving ?? (submit.busy ? asked : null),
    error: nowhere
      ? new Error(t("This way of signing in is not set up correctly. Tell an administrator."))
      : submit.error,
  };
}
