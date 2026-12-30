import { type PublicSettings, publicSettingsSchema, publicLinkRoutes as routes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, apiQuery, call, keptRead } from "../../../api/index.ts";
import { useSubmit } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  DialogError,
  ErrorState,
  Field,
  Loading,
  PageHeader,
  SkeletonText,
  Switch,
  TextArea,
} from "../../../ui/index.ts";
import { OneCopied } from "../../collections/last-copied.tsx";
import { PublicLinks } from "../../collections/PublicLinks.tsx";
import { AdminScreen } from "../people/AdminScreen.tsx";

/** Installation-wide publication settings and the addresses they govern. */
export function PublicLinksPage() {
  const kept = keptRead(useQuery(apiQuery(routes.settings)));
  return (
    <AdminScreen
      area="public-links"
      title={t("Public links")}
      crumbs={[t("Public links")]}
      unread={kept.unread}
    >
      <PageHeader title={t("Public links")} />
      {kept.state === "pending" ? (
        <Loading label={t("Loading settings")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : kept.state === "shown" ? (
        <>
          <Settings saved={kept.data} />
          {kept.data.enabled ? (
            <OneCopied>
              <PublicLinks />
            </OneCopied>
          ) : null}
        </>
      ) : (
        <ErrorState
          title={t("Could not load public links")}
          error={kept.error}
          onRetry={kept.retry}
          retrying={kept.retrying}
        />
      )}
    </AdminScreen>
  );
}

function Settings({ saved }: { saved: PublicSettings }) {
  const client = useQueryClient();
  const submit = useSubmit();
  const [draft, setDraft] = useState<{
    base: PublicSettings;
    enabled: boolean;
    sites: string;
  } | null>(null);
  const form = draft ?? { base: saved, enabled: saved.enabled, sites: saved.origins.join("\n") };
  const origins = [
    ...new Set(
      form.sites
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const parsed = publicSettingsSchema.safeParse({ ...form.base, enabled: form.enabled, origins });
  const discard = () => {
    submit.end();
    setDraft(null);
  };
  return (
    <form
      className="sharing__settings"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !submit.busy) discard();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!parsed.success || !draft) return;
        void submit.run(({ signal }) => call(routes.configure, { body: parsed.data }, { signal }), {
          done: (data) => {
            client.setQueryData(apiQuery(routes.settings).queryKey, data);
            void client.invalidateQueries({ queryKey: apiKey(routes.allowed) });
            void client.invalidateQueries({ queryKey: apiKey(routes.list) });
            setDraft(null);
          },
        });
      }}
    >
      <Switch
        checked={form.enabled}
        disabled={submit.busy}
        onCheckedChange={(enabled) => setDraft({ ...form, enabled })}
        description={t("Turning this off stops every public link until you turn it back on.")}
      >
        {t("Allow public links")}
      </Switch>
      <Field
        label={t("Sites that can frame public pages")}
        help={t("One origin per line. Leave blank to prevent framing.")}
        error={parsed.error?.issues[0]?.message}
      >
        <TextArea
          disabled={submit.busy}
          placeholder="https://example.org"
          value={form.sites}
          onChange={(e) => setDraft({ ...form, sites: e.currentTarget.value })}
        />
      </Field>
      <DialogError error={submit.error} />
      {draft ? (
        <div className="sharing__buttons">
          <Button type="submit" variant="primary" disabled={!parsed.success} loading={submit.busy}>
            {t("Save")}
          </Button>
          <Button disabled={submit.busy} onClick={discard}>
            {t("Discard")}
          </Button>
        </div>
      ) : null}
    </form>
  );
}
