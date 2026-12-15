import "./subscriptions.css";
import { subscriptionRoutes as routes } from "@novi/core";
import { useEffect, useState } from "react";
import { call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { Button, DialogError } from "../../ui/index.ts";

/** The browser never sends the fragment with the page request. */
export function Unsubscribe() {
  const [token] = useState(() => window.location.hash.slice(1));
  const [stopped, setStopped] = useState<{ name: string; canUndo: boolean } | null>(null);
  const [undone, setUndone] = useState(false);
  const { busy, error, run } = useSubmit();
  useEffect(() => {
    void run(
      ({ signal }) => call(routes.unsubscribe, { body: { token, undo: false } }, { signal }),
      { done: setStopped },
    );
  }, [run, token]);
  return (
    <main className="reports reports__stop">
      {undone ? (
        <h1>{t("You’ll receive this subscription again.")}</h1>
      ) : stopped ? (
        <>
          <h1>{t("You’ve stopped receiving this {item}.", { item: stopped.name })}</h1>
          {stopped.canUndo ? (
            <Button
              loading={busy}
              onClick={() =>
                void run(
                  ({ signal }) =>
                    call(routes.unsubscribe, { body: { token, undo: true } }, { signal }),
                  { done: () => setUndone(true) },
                )
              }
            >
              {t("Undo")}
            </Button>
          ) : null}
        </>
      ) : null}
      {error ? <DialogError error={error} /> : null}
    </main>
  );
}
