import "./settings.css";
import {
  type InstanceSettings,
  isNoviError,
  type SettingsRead,
  settingsRoutes,
  type WeekStart,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { type FormEvent, useMemo, useState } from "react";
import { apiQuery, authStatusQuery, call } from "../../../api/index.ts";
import { keepFieldChangesSince } from "../../../app/drafts.ts";
import { ConflictDialog, isAbort, useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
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
  return (
    <AdminScreen area="settings" title={t("Settings")} crumbs={[t("Settings")]} width="narrow">
      <PageHeader title={t("Settings")} />
      {settings.isPending ? (
        <Loading label={t("Loading the settings")}>
          <SkeletonText lines={6} />
        </Loading>
      ) : settings.data === undefined ? (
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
        <SettingsForm saved={settings.data} />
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

/** What a draft of the settings started from `base` changes. */
function changesOf(base: InstanceSettings, draft: InstanceSettings): Partial<InstanceSettings> {
  const changes: Partial<InstanceSettings> = {};
  if (draft.siteName.trim() !== base.siteName) changes.siteName = draft.siteName.trim();
  if (draft.reportTimeZone !== base.reportTimeZone) changes.reportTimeZone = draft.reportTimeZone;
  if (draft.weekStart !== base.weekStart) changes.weekStart = draft.weekStart;
  return changes;
}

/** A draft started from `base` moved onto newer settings: what it changed stays changed. */
function rebaseSettings(
  base: InstanceSettings,
  draft: InstanceSettings,
  next: InstanceSettings,
): InstanceSettings {
  const changes = changesOf(base, draft);
  return {
    siteName: changes.siteName === undefined ? next.siteName : draft.siteName,
    reportTimeZone:
      changes.reportTimeZone === undefined ? next.reportTimeZone : draft.reportTimeZone,
    weekStart: changes.weekStart === undefined ? next.weekStart : draft.weekStart,
  };
}

/** The settings a form edits, without the revision they were read at. */
function fieldsOf({ revision: _, ...settings }: SettingsRead): InstanceSettings {
  return settings;
}

/**
 * The settings as a form. While it holds changes it keeps the read it was
 * started from, and saving names that read's revision: when someone else
 * changed the settings since, the server refuses, and the person chooses
 * whose changes to keep.
 */
function SettingsForm({ saved }: { saved: SettingsRead }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"save">();
  const saving = once.isPending("save");
  const [base, setBase] = useState(saved);
  const [draft, setDraft] = useState(() => fieldsOf(saved));
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [theirs, setTheirs] = useState<SettingsRead | null>(null);
  const zones = useMemo(() => timeZoneOptions(base.reportTimeZone), [base.reportTimeZone]);
  const weekdays = useMemo(() => weekdayOptions(), []);
  const changes = changesOf(base, draft);
  const dirty = Object.keys(changes).length > 0;
  if (!dirty && !saving && saved !== base) {
    setBase(saved);
    setDraft((current) => rebaseSettings(base, current, saved));
  }

  const key = apiQuery(settingsRoutes.get).queryKey;
  /** Puts an answer in the page's cache and gives the cached copy. */
  const cache = (read: SettingsRead) => {
    queryClient.setQueryData(key, read);
    return queryClient.getQueryData(key) ?? read;
  };
  const moveTo = (from: SettingsRead, next: SettingsRead) => {
    setBase(next);
    setDraft((current) => rebaseSettings(from, current, next));
  };
  const save = (from: SettingsRead, sent: InstanceSettings) =>
    once.run("save", async () => {
      setError(null);
      const signal = leaving();
      try {
        const next = await call(
          settingsRoutes.update,
          { body: { revision: from.revision, ...changesOf(from, sent) } },
          { signal },
        );
        // The site's name is in every page's title, read from the sign-in status.
        queryClient.setQueryData(authStatusQuery().queryKey, (status) =>
          status ? { ...status, siteName: next.siteName } : status,
        );
        // What was sent is saved; what changed since it was sent stays a change.
        const now = cache(next);
        setBase(now);
        setDraft((current) => keepFieldChangesSince(sent, current, fieldsOf(now)));
        toast({ tone: "success", title: t("Saved") });
      } catch (caught) {
        if (isAbort(caught)) return;
        if (isNoviError(caught) && caught.code === "conflict") {
          const now = await call(settingsRoutes.get, undefined, { signal }).catch(() => null);
          if (signal.aborted) return;
          if (now) {
            setTheirs(cache(now));
            return;
          }
        }
        setError(caught);
      }
    });
  const server =
    isNoviError(error) && error.code === "invalid-request"
      ? serverFieldErrors(error.details, "body")
      : {};
  const nameError =
    tried && draft.siteName.trim() === "" ? t("A name is needed.") : server.siteName;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (draft.siteName.trim() === "" || !dirty) return;
    void save(base, draft);
  };
  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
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
          error !== null && !nameError && !server.reportTimeZone && !server.weekStart ? error : null
        }
      />
      <div className="settings-form__actions">
        <Button type="submit" variant="primary" loading={saving} disabled={!dirty}>
          {t("Save changes")}
        </Button>
      </div>
      <ConflictDialog
        open={theirs !== null}
        title={t("Someone else changed the settings")}
        onClose={() => setTheirs(null)}
        onTakeTheirs={() => {
          if (!theirs) return;
          setBase(theirs);
          setDraft(fieldsOf(theirs));
        }}
        onKeepMine={() => {
          if (theirs) moveTo(base, theirs);
        }}
      />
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
