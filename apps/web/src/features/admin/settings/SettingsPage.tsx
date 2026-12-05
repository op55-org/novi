import "./settings.css";
import { type InstanceSettings, isNoviError, settingsRoutes, type WeekStart } from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { type FormEvent, useMemo, useRef, useState } from "react";
import { apiQuery, authStatusQuery, call } from "../../../api/index.ts";
import { locale, t } from "../../../i18n/index.ts";
import {
  Button,
  Combobox,
  ConfirmDialog,
  DialogError,
  ErrorState,
  Field,
  Loading,
  NoAccess,
  PageHeader,
  Select,
  SkeletonText,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { isForbidden } from "../people/data.ts";

/** The instance's settings: its name, the time zone reports are computed in, and the day weeks start. */
export function SettingsPage() {
  const settings = useQuery(apiQuery(settingsRoutes.get));
  const [version, setVersion] = useState(0);
  return (
    <AdminScreen area="settings" title={t("Settings")} crumbs={[t("Settings")]} width="narrow">
      <PageHeader title={t("Settings")} />
      {settings.isPending ? (
        <Loading label={t("Loading the settings")}>
          <SkeletonText lines={6} />
        </Loading>
      ) : settings.isError ? (
        isForbidden(settings.error) ? (
          <NoAccess what={t("settings")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the settings")}
            error={settings.error}
            onRetry={() => void settings.refetch()}
            retrying={settings.isRefetching}
          />
        )
      ) : (
        <SettingsForm
          key={version}
          saved={settings.data}
          onSaved={() => setVersion((current) => current + 1)}
        />
      )}
    </AdminScreen>
  );
}

/** The time zones the browser knows, with UTC first. */
function timeZoneOptions(current: string) {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    zones = [];
  }
  const all = ["UTC", ...zones.filter((zone) => zone !== "UTC")];
  if (!all.includes(current)) all.push(current);
  return all.map((zone) => ({ value: zone, label: zone.replaceAll("_", " ") }));
}

/** The days of the week by number, 0 for Sunday, in the app's language. */
function weekdayOptions() {
  const format = new Intl.DateTimeFormat(locale(), { weekday: "long", timeZone: "UTC" });
  // 4 January 1970 was a Sunday.
  return Array.from({ length: 7 }, (_, day) => ({
    value: String(day),
    label: format.format(new Date(Date.UTC(1970, 0, 4 + day))),
  }));
}

function SettingsForm({ saved, onSaved }: { saved: InstanceSettings; onSaved: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState(saved);
  const [tried, setTried] = useState(false);
  const justSaved = useRef(false);
  const zones = useMemo(() => timeZoneOptions(saved.reportTimeZone), [saved.reportTimeZone]);
  const weekdays = useMemo(() => weekdayOptions(), []);
  const changes: Partial<InstanceSettings> = {};
  if (draft.siteName.trim() !== saved.siteName) changes.siteName = draft.siteName.trim();
  if (draft.reportTimeZone !== saved.reportTimeZone) changes.reportTimeZone = draft.reportTimeZone;
  if (draft.weekStart !== saved.weekStart) changes.weekStart = draft.weekStart;
  const dirty = Object.keys(changes).length > 0;

  const save = useMutation({
    mutationFn: () => call(settingsRoutes.update, { body: changes }),
    onSuccess: async (next) => {
      justSaved.current = true;
      queryClient.setQueryData(apiQuery(settingsRoutes.get).queryKey, next);
      // The site's name is in every page's title, read from the sign-in status.
      queryClient.setQueryData(authStatusQuery().queryKey, (status) =>
        status ? { ...status, siteName: next.siteName } : status,
      );
      toast({ tone: "success", title: t("Saved") });
      onSaved();
    },
  });
  const server =
    isNoviError(save.error) && save.error.code === "invalid-request"
      ? serverFieldErrors(save.error.details, "body")
      : {};
  const nameError =
    tried && draft.siteName.trim() === "" ? t("A name is needed.") : server.siteName;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (draft.siteName.trim() === "" || !dirty) return;
    save.mutate();
  };
  const blocker = useBlocker({
    shouldBlockFn: () => dirty && !justSaved.current && !save.isPending,
    enableBeforeUnload: () => dirty && !justSaved.current,
    withResolver: true,
  });

  return (
    <form className="settings-form" onSubmit={submit} noValidate>
      <Field label={t("Site name")} error={nameError}>
        <TextField
          value={draft.siteName}
          onChange={(event) => setDraft({ ...draft, siteName: event.target.value })}
          autoComplete="off"
          maxLength={255}
        />
      </Field>
      <Field label={t("Time zone")} error={server.reportTimeZone}>
        <Combobox
          value={draft.reportTimeZone}
          onValueChange={(zone) => setDraft({ ...draft, reportTimeZone: zone })}
          options={zones}
          searchLabel={t("Search time zones")}
        />
      </Field>
      <Field label={t("Weeks start on")} error={server.weekStart}>
        <Select
          value={String(draft.weekStart)}
          onValueChange={(day) => setDraft({ ...draft, weekStart: Number(day) as WeekStart })}
          options={weekdays}
        />
      </Field>
      <DialogError
        error={
          save.isError && !nameError && !server.reportTimeZone && !server.weekStart
            ? save.error
            : null
        }
      />
      <div className="settings-form__actions">
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>
          {t("Save changes")}
        </Button>
      </div>
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.status === "blocked") blocker.reset();
        }}
        title={t("Leave without saving?")}
        description={t("Your changes to the settings will be lost.")}
        confirmLabel={t("Leave")}
        tone="danger"
        onConfirm={async () => {
          if (blocker.status === "blocked") blocker.proceed();
        }}
      />
    </form>
  );
}
