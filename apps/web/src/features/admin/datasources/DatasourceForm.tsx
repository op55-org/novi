import {
  type DatasourceDetail,
  datasourceRoutes,
  type Engine,
  type FormSpec,
  type FormValue,
  isNoviError,
} from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { ChevronRight, CircleAlert, CircleCheck, PlugZap, ShieldCheck } from "lucide-react";
import { Collapsible } from "radix-ui";
import { type FormEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { formControls } from "../../../ui/formValue.ts";
import {
  Button,
  Combobox,
  ConfirmDialog,
  Field,
  Form,
  formValueToSubmit,
  initialFormValue,
  Link,
  RadioGroup,
  Select,
  Switch,
  serverFieldErrors,
  TextArea,
  TextField,
  validateForm,
} from "../../../ui/index.ts";
import { invalidateDatasources } from "./data.ts";
import {
  accessChoices,
  type InitialAccess,
  readOnlySentence,
  syncIntervalChoices,
  timeZones,
} from "./words.ts";

/**
 * Adding or changing a data source: its name, the engine's own connection
 * form (rendered from the driver's `FormSpec`, never written per engine),
 * who may use it (when adding), sampling, and, one click further, its time
 * zone and how often it syncs.
 *
 * Saving a connection that changed tests it first. A test that fails
 * because the database could not be reached offers to save anyway, which
 * the server allows; one that fails because a setting is wrong does not.
 */

export interface DatasourceFormProps {
  engine: Engine;
  /** The saved source, when changing one; absent when adding one. */
  saved?: DatasourceDetail | undefined;
  onSaved: (detail: DatasourceDetail) => void;
  /** A way out beside the buttons: back to choosing an engine. */
  cancel?: ReactNode;
}

interface Draft {
  name: string;
  description: string;
  settings: FormValue;
  access: InitialAccess;
  profiling: boolean;
  timeZone: string | null;
  syncIntervalMinutes: number;
}

function startDraft(engine: Engine, saved: DatasourceDetail | undefined): Draft {
  return {
    name: saved?.name ?? "",
    description: saved?.description ?? "",
    settings: initialFormValue(engine.form, saved?.settings),
    access: "none",
    profiling: saved?.profiling ?? true,
    timeZone: saved?.timeZone ?? null,
    syncIntervalMinutes: saved?.syncIntervalMinutes ?? 60,
  };
}

/** Where the last test or save stands. */
type Check =
  | { state: "idle" }
  | { state: "testing"; whileSaving: boolean }
  | { state: "passed"; version: string }
  | { state: "failed"; error: unknown; whileSaving: boolean };

/** Messages from the server by what they concern: the form's own fields, and the engine's settings. */
interface ServerErrors {
  fields: Record<string, string>;
  settings: Record<string, string>;
}

const NO_ERRORS: ServerErrors = { fields: {}, settings: {} };

/**
 * What a failure says about particular controls: the setting a driver
 * named (`details.field`), and the issues of a body the server refused.
 */
function serverErrors(error: unknown, spec: FormSpec): ServerErrors {
  if (!isNoviError(error)) return NO_ERRORS;
  const settingKeys = new Set(formControls(spec).map((control) => control.key));
  const out: ServerErrors = {
    fields: {},
    settings: { ...serverFieldErrors(error.details, "body.settings") },
  };
  const named = error.details?.field;
  if (typeof named === "string") {
    if (settingKeys.has(named)) out.settings[named] = error.message;
    else out.fields[named] = error.message;
  }
  for (const [key, message] of Object.entries(serverFieldErrors(error.details, "body"))) {
    if (key !== "settings" && out.fields[key] === undefined) out.fields[key] = message;
  }
  return out;
}

/** Whether saving may go on after this test failure: the database was not reachable, which the server lets a source be saved with. */
function mayConnectAnyway(error: unknown): boolean {
  return isNoviError(error) && error.code === "datasource-unavailable";
}

export function DatasourceForm({ engine, saved, onSaved, cancel }: DatasourceFormProps) {
  const queryClient = useQueryClient();
  const adding = saved === undefined;
  // What the form started from: the saved source, until a save gives a newer one.
  const [start, setStart] = useState<Draft>(() => startDraft(engine, saved));
  const [draft, setDraft] = useState<Draft>(start);
  // Set when a save succeeds, so leaving right after it is not taken for leaving unsaved work.
  const justSaved = useRef(false);
  const [tried, setTried] = useState(false);
  const [check, setCheck] = useState<Check>({ state: "idle" });
  const [server, setServer] = useState<ServerErrors>(NO_ERRORS);
  const formRef = useRef<HTMLFormElement>(null);
  const nameId = useId();
  const resultId = useId();

  const secrets = saved?.secrets ?? {};
  const sentSettings = formValueToSubmit(engine.form, draft.settings);
  const connectionChanged =
    adding ||
    JSON.stringify(sentSettings) !== JSON.stringify(formValueToSubmit(engine.form, start.settings));
  const dirty = JSON.stringify(draft) !== JSON.stringify(start);

  const clientSettingErrors = tried ? validateForm(engine.form, draft.settings, secrets) : {};
  const settingErrors = { ...server.settings, ...clientSettingErrors };
  const nameError =
    tried && draft.name.trim() === "" ? t("Give the data source a name.") : server.fields.name;

  const change = (patch: Partial<Draft>) => {
    justSaved.current = false;
    setDraft((current) => ({ ...current, ...patch }));
    // What the server said about a field no longer holds once it changes.
    setServer((current) => {
      const fields = { ...current.fields };
      for (const key of Object.keys(patch)) delete fields[key];
      return { ...current, fields };
    });
  };

  const changeSettings = (settings: FormValue) => {
    const changed = new Set(
      [...Object.keys(settings), ...Object.keys(draft.settings)].filter(
        (key) => JSON.stringify(settings[key]) !== JSON.stringify(draft.settings[key]),
      ),
    );
    justSaved.current = false;
    setDraft((current) => ({ ...current, settings }));
    setServer((current) => ({
      ...current,
      settings: Object.fromEntries(
        Object.entries(current.settings).filter(([key]) => !changed.has(key)),
      ),
    }));
    // A test result is about the values it tried.
    setCheck({ state: "idle" });
  };

  const test = useMutation({
    mutationFn: () =>
      call(datasourceRoutes.test, {
        body: {
          engine: engine.id,
          settings: sentSettings,
          ...(saved ? { datasourceId: saved.id } : {}),
        },
      }),
  });

  const save = useMutation({
    mutationFn: async (): Promise<DatasourceDetail> => {
      const common = {
        name: draft.name.trim(),
        description: draft.description.trim() === "" ? null : draft.description.trim(),
        timeZone: draft.timeZone,
        syncIntervalMinutes: draft.syncIntervalMinutes,
        profiling: draft.profiling,
      };
      if (saved === undefined) {
        return call(datasourceRoutes.create, {
          body: { ...common, engine: engine.id, settings: sentSettings, access: draft.access },
        });
      }
      return call(datasourceRoutes.update, {
        params: { id: saved.id },
        body: {
          ...common,
          settingsVersion: saved.settingsVersion,
          ...(connectionChanged ? { settings: sentSettings } : {}),
        },
      });
    },
    onSuccess: async (detail) => {
      justSaved.current = true;
      const next = startDraft(engine, detail);
      setStart(next);
      setDraft(next);
      setTried(false);
      setCheck({ state: "idle" });
      await invalidateDatasources(queryClient);
      onSaved(detail);
    },
    onError: (error) => setServer(serverErrors(error, engine.form)),
  });

  /** Runs the test with the values as typed; true when it passed. */
  const runTest = async (whileSaving: boolean): Promise<boolean> => {
    setCheck({ state: "testing", whileSaving });
    setServer(NO_ERRORS);
    try {
      const { version } = await test.mutateAsync();
      setCheck({ state: "passed", version });
      return true;
    } catch (error) {
      setCheck({ state: "failed", error, whileSaving });
      setServer(serverErrors(error, engine.form));
      return false;
    }
  };

  /** Checks what is typed, marking what is missing; focuses the first problem. */
  const ready = (): boolean => {
    setTried(true);
    const missing =
      draft.name.trim() === "" ||
      Object.keys(validateForm(engine.form, draft.settings, secrets)).length > 0;
    if (missing) {
      // After React draws the marks, take the person to the first one.
      window.setTimeout(() => {
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      }, 0);
    }
    return !missing;
  };

  const testNow = () => {
    if (!ready()) return;
    void runTest(false);
  };

  const submit = async (event?: FormEvent, anyway = false) => {
    event?.preventDefault();
    if (!ready()) return;
    if (connectionChanged && !anyway && !(await runTest(true))) return;
    save.mutate();
  };

  const blocker = useBlocker({
    shouldBlockFn: () => dirty && !justSaved.current && !save.isPending,
    enableBeforeUnload: () => dirty && !justSaved.current,
    withResolver: true,
  });

  const saving = save.isPending || (check.state === "testing" && check.whileSaving);
  const readOnlyNote = (
    <div className="ds-note">
      <ShieldCheck aria-hidden />
      <p>
        {t(
          "Novi only reads from data sources. Where the database asks for an account, give Novi one that can only read.",
        )}{" "}
        {readOnlySentence(engine.capabilities.readOnly)}
      </p>
    </div>
  );

  return (
    <form ref={formRef} className="ds-form" onSubmit={(event) => void submit(event)} noValidate>
      <section className="ds-form__section" aria-labelledby={`${nameId}-about`}>
        <h2 className="ds-form__title" id={`${nameId}-about`}>
          {t("About it")}
        </h2>
        <Field
          id={nameId}
          label={t("Name")}
          help={t("What people will see it called: “Shop”, “Warehouse”, “Billing”.")}
          error={nameError}
          required
        >
          <TextField
            value={draft.name}
            onChange={(event) => change({ name: event.target.value })}
            autoComplete="off"
            maxLength={255}
          />
        </Field>
        <Field label={t("Description")} optional error={server.fields.description}>
          <TextArea
            value={draft.description}
            onChange={(event) => change({ description: event.target.value })}
            rows={2}
            placeholder={t("What it holds, and who looks after it")}
          />
        </Field>
      </section>

      <section className="ds-form__section" aria-labelledby={`${nameId}-connection`}>
        <h2 className="ds-form__title" id={`${nameId}-connection`}>
          {t("Connection")}
        </h2>
        {readOnlyNote}
        <Form
          spec={engine.form}
          value={draft.settings}
          onChange={changeSettings}
          secrets={secrets}
          errors={settingErrors}
          disabled={save.isPending}
        />
      </section>

      {adding ? (
        <section className="ds-form__section">
          <RadioGroup
            legend={<span className="ds-form__title">{t("Who may use it")}</span>}
            help={t("You can change this later in Permissions, group by group.")}
            value={draft.access}
            onValueChange={(value) => change({ access: value as InitialAccess })}
            options={accessChoices()}
          />
        </section>
      ) : (
        <section className="ds-form__section" aria-labelledby={`${nameId}-access`}>
          <h2 className="ds-form__title" id={`${nameId}-access`}>
            {t("Who may use it")}
          </h2>
          <p className="ds-form__text">
            {t("Which groups may see and build questions on it is set in")}{" "}
            <Link to="/admin/permissions">{t("Permissions")}</Link>.
          </p>
        </section>
      )}

      <section className="ds-form__section" aria-labelledby={`${nameId}-syncing`}>
        <h2 className="ds-form__title" id={`${nameId}-syncing`}>
          {t("Syncing")}
        </h2>
        <Switch
          checked={draft.profiling}
          onCheckedChange={(profiling) => change({ profiling })}
          description={t(
            "After each sync, Novi reads up to 10,000 rows of each table to learn what its fields hold. That gives filters lists of values and charts sensible bins. On a warehouse that bills by the data it reads, each sample is a query that reads rows nobody asked for, and costs money.",
          )}
        >
          {t("Sample tables to learn what their fields hold")}
        </Switch>
        <SyncOptions draft={draft} change={change} />
      </section>

      <div className="ds-form__result" id={resultId}>
        <CheckResult
          check={check}
          saving={save.isPending}
          saveError={save.error}
          adding={adding}
          onSaveAnyway={() => void submit(undefined, true)}
        />
      </div>

      <div className="ds-form__actions">
        {cancel}
        <Button
          onClick={testNow}
          loading={check.state === "testing" && !check.whileSaving}
          disabled={saving}
          icon={<PlugZap />}
          aria-describedby={resultId}
        >
          {t("Test connection")}
        </Button>
        <Button type="submit" variant="primary" loading={saving} disabled={!adding && !dirty}>
          {adding ? t("Connect") : t("Save changes")}
        </Button>
      </div>

      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        title={t("Leave without saving?")}
        description={t("What you typed in this form will be lost.")}
        confirmLabel={t("Leave")}
        tone="danger"
        onConfirm={async () => blocker.proceed?.()}
      />
    </form>
  );
}

/** The time zone and how often to sync, one click further: they rarely need changing. */
function SyncOptions({ draft, change }: { draft: Draft; change: (patch: Partial<Draft>) => void }) {
  const [open, setOpen] = useState(false);
  const zones = useMemo(
    () => [
      { value: "", label: t("UTC (the default)") },
      ...timeZones()
        .filter((zone) => zone !== "UTC")
        .map((zone) => ({ value: zone, label: zone.replaceAll("_", " "), keywords: zone })),
    ],
    [],
  );
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="ui-form__advanced">
      <Collapsible.Trigger className="ui-form__advanced-toggle">
        <ChevronRight aria-hidden />
        {t("Time zone and sync schedule")}
      </Collapsible.Trigger>
      <Collapsible.Content className="ui-form__advanced-body">
        <Field
          label={t("Time zone")}
          help={t(
            "Dates and times this database stores without a time zone are read as this zone's local time.",
          )}
        >
          <Combobox
            value={draft.timeZone ?? ""}
            onValueChange={(zone) => change({ timeZone: zone === "" ? null : zone })}
            options={zones}
            searchLabel={t("Search time zones")}
            emptyText={t("No time zone matches.")}
          />
        </Field>
        <Field
          label={t("How often to sync")}
          help={t(
            "Sync reads the list of tables and fields, not their rows. Novi also syncs after the connection changes.",
          )}
        >
          <Select
            value={String(draft.syncIntervalMinutes)}
            onValueChange={(value) => change({ syncIntervalMinutes: Number(value) })}
            options={syncIntervalChoices(draft.syncIntervalMinutes)}
          />
        </Field>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

interface CheckResultProps {
  check: Check;
  saving: boolean;
  saveError: unknown;
  adding: boolean;
  onSaveAnyway: () => void;
}

/** What the last test or save found, in place under the form, announced as it changes. */
function CheckResult({ check, saving, saveError, adding, onSaveAnyway }: CheckResultProps) {
  if (saveError) {
    return (
      <div className="ds-result" data-tone="danger" role="alert">
        <CircleAlert aria-hidden />
        <div>
          <p className="ds-result__title">
            {adding
              ? t("Novi could not add this data source")
              : t("Novi could not save the changes")}
          </p>
          <p>{saveError instanceof Error ? saveError.message : t("Try again.")}</p>
        </div>
      </div>
    );
  }
  switch (check.state) {
    case "idle":
      return <div role="status" />;
    case "testing":
      return (
        <div className="ds-result" role="status">
          <p>{t("Testing the connection…")}</p>
        </div>
      );
    case "passed":
      return (
        <div className="ds-result" data-tone="success" role="status">
          <CircleCheck aria-hidden />
          <div>
            <p className="ds-result__title">
              {saving ? t("Connected. Saving…") : t("Novi connected to the database.")}
            </p>
            <p>{t("It reports {version}.", { version: check.version })}</p>
          </div>
        </div>
      );
    case "failed":
      return (
        <div className="ds-result" data-tone="danger" role="alert">
          <CircleAlert aria-hidden />
          <div>
            <p className="ds-result__title">{t("Novi could not connect")}</p>
            <p>
              {check.error instanceof Error
                ? check.error.message
                : t("The test failed in a way the server did not explain.")}
            </p>
            {check.whileSaving && mayConnectAnyway(check.error) ? (
              <div className="ds-result__actions">
                <p>
                  {adding
                    ? t(
                        "You can add it anyway, for a database that is not reachable yet; its sync will fail until it is.",
                      )
                    : t(
                        "You can save anyway, for a database that is not reachable yet; its sync will fail until it is.",
                      )}
                </p>
                <Button onClick={onSaveAnyway}>
                  {adding ? t("Connect anyway") : t("Save anyway")}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      );
  }
}
