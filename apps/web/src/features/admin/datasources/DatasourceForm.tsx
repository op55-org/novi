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
  Notice,
  RadioGroup,
  Select,
  Switch,
  serverFieldErrors,
  TextArea,
  TextField,
  validateForm,
} from "../../../ui/index.ts";
import { invalidateDatasources } from "./data.ts";
import { accessChoices, type InitialAccess, syncIntervalChoices, timeZones } from "./words.ts";

/**
 * Adding or changing a data source: its name, the engine's own connection
 * form (rendered from the driver's `FormSpec`, never written per engine),
 * who may use it (when adding), and, under the form's one "Advanced
 * options", sampling, its time zone, and how often it syncs.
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
    // Sampling reads rows nobody asked for, which an engine that bills by
    // the data read charges for: off by default there, as the server does.
    profiling: saved?.profiling ?? !engine.capabilities.billsByRead,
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

  return (
    <form ref={formRef} className="ds-form" onSubmit={(event) => void submit(event)} noValidate>
      <div className="ds-form__group">
        <Field id={nameId} label={t("Name")} error={nameError} required>
          <TextField
            value={draft.name}
            onChange={(event) => change({ name: event.target.value })}
            autoComplete="off"
            maxLength={255}
            placeholder={t("Warehouse")}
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
      </div>

      {engine.capabilities.readOnly === "none" ? (
        // This engine cannot be held to reading, so the account is what keeps the data safe.
        <p className="ds-form__caution">{t("Give Novi an account that can only read.")}</p>
      ) : null}

      <Form
        spec={engine.form}
        value={draft.settings}
        onChange={changeSettings}
        secrets={secrets}
        errors={settingErrors}
        disabled={save.isPending}
        advanced={<AdvancedSettings draft={draft} change={change} />}
      >
        {adding ? (
          <RadioGroup
            legend={t("Who may use it")}
            value={draft.access}
            onValueChange={(value) => change({ access: value as InitialAccess })}
            options={accessChoices()}
          />
        ) : null}
      </Form>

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

/** What most people never change: sampling, the time zone, and how often to sync. */
function AdvancedSettings({
  draft,
  change,
}: {
  draft: Draft;
  change: (patch: Partial<Draft>) => void;
}) {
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
    <>
      <Switch checked={draft.profiling} onCheckedChange={(profiling) => change({ profiling })}>
        {t("Sample tables after each sync")}
      </Switch>
      <Field label={t("Database time zone")}>
        <Combobox
          value={draft.timeZone ?? ""}
          onValueChange={(zone) => change({ timeZone: zone === "" ? null : zone })}
          options={zones}
          searchLabel={t("Search time zones")}
          emptyText={t("No time zone matches.")}
        />
      </Field>
      <Field label={t("Sync tables and fields")}>
        <Select
          value={String(draft.syncIntervalMinutes)}
          onValueChange={(value) => change({ syncIntervalMinutes: Number(value) })}
          options={syncIntervalChoices(draft.syncIntervalMinutes)}
        />
      </Field>
    </>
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
      <Notice
        tone="danger"
        role="alert"
        title={
          adding ? t("Novi could not add this data source") : t("Novi could not save the changes")
        }
      >
        {saveError instanceof Error ? saveError.message : t("Try again.")}
      </Notice>
    );
  }
  switch (check.state) {
    case "idle":
      return <div role="status" />;
    case "testing":
      return (
        <div className="ds-testing" role="status">
          {t("Testing the connection…")}
        </div>
      );
    case "passed":
      return (
        <Notice
          tone="success"
          role="status"
          title={saving ? t("Connected. Saving…") : t("Connected")}
        >
          {check.version}
        </Notice>
      );
    case "failed": {
      const anyway = check.whileSaving && mayConnectAnyway(check.error);
      return (
        <Notice
          tone="danger"
          role="alert"
          title={t("Novi could not connect")}
          action={
            anyway ? (
              <Button onClick={onSaveAnyway}>
                {adding ? t("Connect anyway") : t("Save anyway")}
              </Button>
            ) : undefined
          }
        >
          {check.error instanceof Error
            ? check.error.message
            : t("The test failed in a way the server did not explain.")}
          {anyway ? ` ${t("Its sync fails until the database can be reached.")}` : null}
        </Notice>
      );
    }
  }
}
