import "./settings.css";
import {
  baseMapSchema,
  DEFAULT_INSTANCE_SETTINGS,
  type InstanceSettings,
  isNoviError,
  MAX_KEPT_DAYS,
  MIN_AUDIT_KEPT_DAYS,
  type SettingsRead,
  SUGGESTED_TRASH_KEPT_DAYS,
  settingsRoutes,
  type WeekStart,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { type FormEvent, useMemo, useState } from "react";
import { apiQuery, authStatusQuery, call } from "../../../api/index.ts";
import { keepFieldChangesSince, sameValue } from "../../../app/drafts.ts";
import { ConflictDialog, isAbort, useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
import { locale, t } from "../../../i18n/index.ts";
import {
  Button,
  Checkbox,
  Combobox,
  ConfirmDialog,
  DialogError,
  ErrorState,
  Field,
  FieldSet,
  Loading,
  NoAccess,
  NumberField,
  PageHeader,
  Select,
  SkeletonText,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { isForbidden } from "../people/data.ts";
import { BaseMapFields, type MapDraft, mapDraft, mapOf } from "./BaseMapFields.tsx";

/**
 * The instance's settings: its name, the time zone reports are computed in,
 * the day weeks start, and how long runs, the audit trail, and what is in
 * the trash are kept.
 */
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

/**
 * How long something is kept, as the form holds it: the days typed stay
 * while "Keep everything" is checked, so unchecking it puts them back.
 */
interface Kept {
  all: boolean;
  days: number | null;
}

/** The settings as the form holds them. */
interface Draft {
  siteName: string;
  reportTimeZone: string;
  weekStart: InstanceSettings["weekStart"];
  runsKept: Kept;
  auditKept: Kept;
  trashKept: Kept;
  map: MapDraft;
}

/** Days kept as the form holds them; the default's days stand ready behind "Keep everything". */
function keptOf(days: number | null, fallback: number | null): Kept {
  return days === null ? { all: true, days: fallback } : { all: false, days };
}

/** Days kept as the settings say them: null for everything, undefined while no days are typed. */
function daysOf(kept: Kept): number | null | undefined {
  return kept.all ? null : (kept.days ?? undefined);
}

/** What a draft of the settings started from `base` changes. */
function changesOf(base: InstanceSettings, draft: Draft): Partial<InstanceSettings> {
  const changes: Partial<InstanceSettings> = {};
  if (draft.siteName.trim() !== base.siteName) changes.siteName = draft.siteName.trim();
  if (draft.reportTimeZone !== base.reportTimeZone) changes.reportTimeZone = draft.reportTimeZone;
  if (draft.weekStart !== base.weekStart) changes.weekStart = draft.weekStart;
  const runs = daysOf(draft.runsKept);
  if (runs !== base.runsKeptDays) changes.runsKeptDays = runs;
  const audit = daysOf(draft.auditKept);
  if (audit !== base.auditKeptDays) changes.auditKeptDays = audit;
  const trash = daysOf(draft.trashKept);
  if (trash !== base.trashKeptDays) changes.trashKeptDays = trash;
  const map = mapOf(draft.map);
  if (!sameValue(map, base.baseMap)) changes.baseMap = map;
  return changes;
}

/** A draft started from `base` moved onto newer settings: what it changed stays changed. */
function rebaseSettings(base: InstanceSettings, draft: Draft, next: InstanceSettings): Draft {
  const changes = changesOf(base, draft);
  const fresh = fieldsOf(next);
  return {
    map: "baseMap" in changes ? draft.map : fresh.map,
    siteName: "siteName" in changes ? draft.siteName : fresh.siteName,
    reportTimeZone: "reportTimeZone" in changes ? draft.reportTimeZone : fresh.reportTimeZone,
    weekStart: "weekStart" in changes ? draft.weekStart : fresh.weekStart,
    runsKept: "runsKeptDays" in changes ? draft.runsKept : fresh.runsKept,
    auditKept: "auditKeptDays" in changes ? draft.auditKept : fresh.auditKept,
    trashKept: "trashKeptDays" in changes ? draft.trashKept : fresh.trashKept,
  };
}

/** The settings as a form holds them. */
function fieldsOf(settings: InstanceSettings): Draft {
  return {
    map: mapDraft(settings.baseMap),
    siteName: settings.siteName,
    reportTimeZone: settings.reportTimeZone,
    weekStart: settings.weekStart,
    runsKept: keptOf(settings.runsKeptDays, DEFAULT_INSTANCE_SETTINGS.runsKeptDays),
    auditKept: keptOf(settings.auditKeptDays, DEFAULT_INSTANCE_SETTINGS.auditKeptDays),
    trashKept: keptOf(settings.trashKeptDays, SUGGESTED_TRASH_KEPT_DAYS),
  };
}

/**
 * The days after which `changes` would have things in the trash deleted
 * for good, where they are let go sooner than `base` has it; null where
 * nothing goes that would not go anyway.
 */
function sooner(base: InstanceSettings, changes: Partial<InstanceSettings>): number | null {
  const days = changes.trashKeptDays ?? null;
  if (days === null) return null;
  return base.trashKeptDays === null || days < base.trashKeptDays ? days : null;
}

/** What is wrong with days kept, at least `least`; nothing when everything is kept. */
function keptProblem(kept: Kept, least: number): string | undefined {
  if (kept.all) return undefined;
  if (kept.days === null) return t("A number of days is needed.");
  if (kept.days < least) {
    return least === 1 ? t("At least a day.") : t("At least {n} days.", { n: least });
  }
  if (kept.days > MAX_KEPT_DAYS) return t("At most {n} days.", { n: MAX_KEPT_DAYS });
  return undefined;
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
  const [attempts, setAttempts] = useState(0);
  const tried = attempts > 0;
  const [error, setError] = useState<unknown>(null);
  const [theirs, setTheirs] = useState<SettingsRead | null>(null);
  // What was submitted, held while the person is asked about what it deletes for good.
  const [asked, setAsked] = useState<{ from: SettingsRead; sent: Draft; days: number } | null>(
    null,
  );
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
  const save = (from: SettingsRead, sent: Draft) =>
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
        toast({
          tone: "success",
          title: sameValue(from.baseMap, next.baseMap)
            ? t("Saved")
            : t("Saved. Reload the page to use the new map settings."),
        });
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
  const runsProblem = keptProblem(draft.runsKept, 1);
  const auditProblem = keptProblem(draft.auditKept, MIN_AUDIT_KEPT_DAYS);
  const runsError = (tried ? runsProblem : undefined) ?? server.runsKeptDays;
  const auditError = (tried ? auditProblem : undefined) ?? server.auditKeptDays;
  const trashProblem = keptProblem(draft.trashKept, 1);
  const trashError = (tried ? trashProblem : undefined) ?? server.trashKeptDays;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAttempts((count) => count + 1);
    if (draft.siteName.trim() === "" || !dirty) return;
    if (runsProblem || auditProblem || trashProblem) return;
    if (draft.map.enabled && !baseMapSchema.safeParse(mapOf(draft.map)).success) return;
    const days = sooner(base, changes);
    if (days !== null && !saving) setAsked({ from: base, sent: draft, days });
    else void save(base, draft);
  };
  /** Days kept, with "Keep everything". */
  const kept = (
    legend: string,
    which: "runsKept" | "auditKept" | "trashKept",
    least: number,
    error: string | undefined,
  ) => {
    const held = draft[which];
    const set = (change: Partial<Kept>) => setDraft({ ...draft, [which]: { ...held, ...change } });
    return (
      <FieldSet legend={legend} error={error}>
        <div className="settings-form__kept">
          <NumberField
            aria-label={t("Days")}
            value={held.all ? null : held.days}
            onValueChange={(days) => set({ days })}
            disabled={held.all}
            invalid={error !== undefined}
            min={least}
            max={MAX_KEPT_DAYS}
            integer
          />
          <Checkbox checked={held.all} onCheckedChange={(all) => set({ all })}>
            {t("Keep everything")}
          </Checkbox>
        </div>
      </FieldSet>
    );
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
      {kept(t("Runs kept (days)"), "runsKept", 1, runsError)}
      {kept(t("Audit trail kept (days)"), "auditKept", MIN_AUDIT_KEPT_DAYS, auditError)}
      {kept(t("Trash kept (days)"), "trashKept", 1, trashError)}
      <BaseMapFields
        draft={draft.map}
        change={(map) => {
          setDraft({ ...draft, map });
          if (server.baseMap) setError(null);
        }}
        attempts={attempts}
        errors={isNoviError(error) ? serverFieldErrors(error.details, "body.baseMap") : {}}
      />
      {/* Set where the server is started (`docs/running.md`), so shown and not changed. */}
      <dl className="settings-form__limits">
        <dt>{t("Values combined from several data sources")}</dt>
        <dd>{base.limits.combineValues.toLocaleString(locale())}</dd>
      </dl>
      <DialogError
        error={error !== null && Object.keys(server).length === 0 && !nameError ? error : null}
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
      {asked ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setAsked(null))}
          title={t("Delete what is in the trash after {count} days?", { count: asked.days })}
          description={t(
            "Novi checks every hour, and leaves what something else still needs until nothing does. This cannot be undone.",
          )}
          confirmLabel={t("Save changes")}
          tone="danger"
          onConfirm={() => save(asked.from, asked.sent)}
        />
      ) : null}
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
