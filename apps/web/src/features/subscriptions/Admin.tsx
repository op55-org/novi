import "./subscriptions.css";
import { type ChannelSettings, type FormValue, subscriptionRoutes as routes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, apiQuery, call, keptRead, meQuery } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  DialogError,
  ErrorState,
  Form,
  formValueToSubmit,
  initialFormValue,
  PageHeader,
  validateForm,
} from "../../ui/index.ts";
import { AdminScreen } from "../admin/people/AdminScreen.tsx";
import { Subscriptions } from "./List.tsx";

/** Channel controls come from the installation, including which changes need secrets again. */
export function DeliveryPage() {
  const channels = keptRead(useQuery(apiQuery(routes.channels)));
  return (
    <AdminScreen
      area="subscriptions"
      title={t("Subscriptions")}
      crumbs={[t("Subscriptions")]}
      unread={channels.unread}
    >
      <PageHeader title={t("Subscriptions")} />
      {channels.state === "lost" ? (
        <ErrorState
          title={t("Could not load settings")}
          error={channels.error}
          onRetry={channels.retry}
          retrying={channels.retrying}
        />
      ) : channels.state === "shown" ? (
        channels.data.map((channel) => <Settings key={channel.id} saved={channel} />)
      ) : null}
      <Subscriptions admin />
    </AdminScreen>
  );
}
function Settings({ saved }: { saved: ChannelSettings }) {
  const client = useQueryClient();
  const submit = useSubmit();
  const [draft, setDraft] = useState<{ base: ChannelSettings; value: FormValue } | null>(null);
  const [tested, setTested] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const { base, value } = draft ?? {
    base: saved,
    value: initialFormValue(saved.form, saved.value),
  };
  const original = initialFormValue(base.form, base.value);
  const reset = base.resetOn.some((k) => value[k] !== original[k]);
  const { secrets } = base;
  const needsSecret =
    reset && Object.keys(secrets).some((k) => value[k] === undefined || value[k] === "");
  const errors = validateForm(base.form, value, secrets);
  function discard() {
    setDraft(null);
    setTested(false);
    setShowErrors(false);
    submit.end();
  }
  return (
    <section className="reports">
      <h2>{base.name}</h2>
      <form
        className="reports__form"
        onKeyDown={(e) => {
          if (e.key === "Escape" && !submit.busy) discard();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          setShowErrors(true);
          setTested(false);
          if (needsSecret || Object.keys(errors).length) return;
          const body = {
            id: base.id,
            revision: base.revision,
            value: formValueToSubmit(base.form, value),
          };
          void submit.run(({ signal }) => call(routes.test, { body }, { signal }), {
            done: (data) => {
              client.setQueryData(
                apiQuery(routes.channels).queryKey,
                (old: ChannelSettings[] | undefined) =>
                  old?.map((c) => (c.id === data.id ? data : c)),
              );
              for (const route of [routes.options, routes.status, routes.list, routes.all])
                void client.invalidateQueries({ queryKey: apiKey(route) });
              // Who is signed in is told whether anything can be sent.
              void client.invalidateQueries({ queryKey: meQuery().queryKey });
              setDraft(null);
              setShowErrors(false);
              setTested(true);
            },
          });
        }}
      >
        <Form
          spec={base.form}
          value={value}
          secrets={secrets}
          errors={showErrors ? errors : {}}
          disabled={submit.busy}
          onChange={(value) => {
            setDraft({ base, value });
            setTested(false);
          }}
        />
        {needsSecret ? (
          <p>{t("Replace or remove the saved credentials for this connection.")}</p>
        ) : null}
        {submit.error ? <DialogError error={submit.error} /> : null}
        {tested ? <p role="status">{t("Test sent to your address.")}</p> : null}
        <div className="reports__actions">
          <Button variant="primary" type="submit" disabled={needsSecret} loading={submit.busy}>
            {t("Send a test")}
          </Button>
          {draft ? (
            <Button disabled={submit.busy} onClick={discard}>
              {t("Discard")}
            </Button>
          ) : null}
        </div>
        <span className="reports__detail">{t("A successful test saves these settings.")}</span>
      </form>
    </section>
  );
}
