import {
  COPY_LIMIT_GB_RANGE,
  type DatasourceDetail,
  DEFAULT_CACHE_TTL_SECONDS,
  DEFAULT_COPY_LIMIT_GB,
  datasourceRoutes,
  type Engine,
  type FormSpec,
  type FormValue,
  isNoviError,
  listedRows,
  type RouteInput,
  STATEMENT_LIMIT_RANGE,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { mayMoveTo } from "../../../app/drafts.ts";
import {
  type Attempt,
  type ConflictChange,
  ConflictDialog,
  isAbort,
  LeaveDialog,
  shortValues,
  useAttempts,
  useFormSave,
} from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { formControls } from "../../../ui/formValue.ts";
import {
  Button,
  Combobox,
  Entries,
  Field,
  Form,
  formValueToSubmit,
  holdsUnreadNumber,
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
import { type AskForChoices, ListedChoices } from "../../../ui/ListedChoices.tsx";
import { choicesFor } from "../choices.ts";
import { enginesQuery, invalidateDatasources } from "./data.ts";
import {
  accessChoices,
  type InitialAccess,
  resultLifetimeChoice,
  resultLifetimeChoices,
  resultLifetimeOf,
  syncIntervalChoices,
  timeZones,
} from "./words.ts";

/**
 * Adding or changing a data source: its name, the engine's own connection
 * form (rendered from the driver's `FormSpec`, never written per engine),
 * who may use it (when adding), and, under the form's one "Advanced
 * options", sampling, its time zone, how often it syncs, how long its
 * results are kept, and how many queries it runs at once.
 *
 * Saving a connection that changed tests it first. A test that fails
 * because the database could not be reached offers to save anyway, which
 * the server allows; one that fails because a setting is wrong does not.
 *
 * What it holds to:
 * - The draft and the read it was started from move together. With
 *   changes, a newer read changes neither: saving names the revision the
 *   draft started from (the connection's, the other properties', or both),
 *   so the server refuses a change based on an older one. The person then
 *   sees what the other person changed and takes theirs or keeps theirs
 *   under their own. Without changes, a newer read is taken.
 * - Connect (or Save) takes one snapshot of the form; the test and the save
 *   act on it. A change to the form before the save is sent ends that
 *   attempt: the form is untested again and nothing is saved.
 * - Leaving with changes asks first, during a save too. It ends what was
 *   pending. A save already sent cannot be taken back: how it ended is
 *   said where the person went (`useFormSave`).
 * - What changes while a save is on its way stays a change, on top of what
 *   was saved: a source just made is then the one the form goes on changing.
 * - Only what changed is sent, so a change here keeps someone else's
 *   change to another property.
 */

export interface DatasourceFormProps {
  engine: Engine;
  /** The saved source, when changing one; absent when adding one. */
  saved?: DatasourceDetail | undefined;
  /** `left`: whether the form holds a change made since the save was sent, to be saved yet. */
  onSaved: (detail: DatasourceDetail, left: boolean) => void;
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
  /** A synced source's largest copy, in gigabytes, as typed; empty for the default. */
  copyLimitGb: string;
  /** How many queries it runs at once, as typed; empty for its engine's default. */
  statementLimit: string;
  /** Seconds its results are kept; null when they are not. */
  cacheTtlSeconds: number | null;
  /** The schemas to read, each name exactly as it is; none for all of them. */
  schemas: string[];
  /** A schema's name typed and not entered yet; it counts as one. */
  schemaTyping: string;
}

const SCHEMAS = { multiple: true };

/** The schemas a draft names, as the API takes them: null for every schema. */
function schemasOf(draft: Pick<Draft, "schemas" | "schemaTyping">): string[] | null {
  const added = listedRows(SCHEMAS, draft.schemaTyping, draft.schemas);
  const names = [...draft.schemas, ...added.map((row) => row.name)];
  return names.length === 0 ? null : names;
}

/** The whole numbers a draft holds as they were typed; empty is the default. */
const NUMBERS = {
  copyLimitGb: {
    range: COPY_LIMIT_GB_RANGE,
    problem: (min: string, max: string) =>
      t("Enter a whole number of gigabytes from {min} to {max}.", { min, max }),
  },
  statementLimit: {
    range: STATEMENT_LIMIT_RANGE,
    problem: (min: string, max: string) =>
      t("Enter a whole number from {min} to {max}.", { min, max }),
  },
} as const;
type NumberKey = keyof typeof NUMBERS;
const NUMBER_KEYS = Object.keys(NUMBERS) as NumberKey[];

/**
 * A number a draft names: a whole one in its range, null for the default,
 * or the words saying what is wrong with it.
 */
function numberOf(
  key: NumberKey,
  draft: Pick<Draft, NumberKey>,
): number | null | { problem: string } {
  const text = draft[key].trim();
  if (text === "") return null;
  const { range, problem } = NUMBERS[key];
  const value = /^\d{1,6}$/.test(text) ? Number(text) : Number.NaN;
  if (value >= range.min && value <= range.max) return value;
  // In digits, as the field takes them: "1,000" is refused.
  return { problem: problem(String(range.min), String(range.max)) };
}

/** What is wrong with the numbers a draft holds as typed, by property. */
function numberProblems(engine: Engine, draft: Draft): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of NUMBER_KEYS) {
    if (key === "copyLimitGb" && !engine.synced) continue;
    const value = numberOf(key, draft);
    if (value !== null && typeof value !== "number") out[key] = value.problem;
  }
  return out;
}

/** The draft and the read it was started from (none when adding). */
interface Held {
  base: DatasourceDetail | undefined;
  draft: Draft;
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
    syncIntervalMinutes: saved?.syncIntervalMinutes ?? engine.synced?.defaultIntervalMinutes ?? 60,
    copyLimitGb: saved?.copyLimitGb == null ? "" : String(saved.copyLimitGb),
    statementLimit: saved?.statementLimit == null ? "" : String(saved.statementLimit),
    // Null is Off, which a source that has it keeps.
    cacheTtlSeconds: saved ? saved.cacheTtlSeconds : DEFAULT_CACHE_TTL_SECONDS,
    schemas: saved?.schemas ?? [],
    schemaTyping: "",
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Update = NonNullable<RouteInput<typeof datasourceRoutes.update>["body"]>;

/** What saving `draft` over `base` sends: only what differs. */
function changesOf(engine: Engine, base: DatasourceDetail, draft: Draft): Update {
  const out: Update = {};
  const name = draft.name.trim();
  if (name !== base.name) out.name = name;
  const description = draft.description.trim() === "" ? null : draft.description.trim();
  if (description !== base.description) out.description = description;
  if (draft.timeZone !== base.timeZone) out.timeZone = draft.timeZone;
  if (draft.syncIntervalMinutes !== base.syncIntervalMinutes) {
    out.syncIntervalMinutes = draft.syncIntervalMinutes;
  }
  if (draft.profiling !== base.profiling) out.profiling = draft.profiling;
  const limit = engine.synced ? numberOf("copyLimitGb", draft) : null;
  // Empty is the default: sent as null only where another number was set.
  if (engine.synced && (limit === null || typeof limit === "number")) {
    if ((limit ?? DEFAULT_COPY_LIMIT_GB) !== base.copyLimitGb) out.copyLimitGb = limit;
  }
  const statements = numberOf("statementLimit", draft);
  if (
    (statements === null || typeof statements === "number") &&
    statements !== base.statementLimit
  ) {
    out.statementLimit = statements;
  }
  if (draft.cacheTtlSeconds !== base.cacheTtlSeconds) out.cacheTtlSeconds = draft.cacheTtlSeconds;
  const schemas = schemasOf(draft);
  if (engine.capabilities.schemas && !same(schemas, base.schemas)) out.schemas = schemas;
  const settings = formValueToSubmit(engine.form, draft.settings);
  if (!same(settings, formValueToSubmit(engine.form, startDraft(engine, base).settings))) {
    out.settings = settings;
  }
  return out;
}

/**
 * `changes` with the revisions of what they touch, as read in `from`: the
 * connection's (`settingsVersion`) and the other properties' (`revision`),
 * so the server refuses a save over someone else's.
 */
function basedOn(changes: Update, from: DatasourceDetail): Update {
  const connection = changes.settings !== undefined || changes.timeZone !== undefined;
  const properties = Object.keys(changes).some((key) => key !== "settings" && key !== "timeZone");
  return {
    ...changes,
    ...(connection ? { settingsVersion: from.settingsVersion } : {}),
    ...(properties ? { revision: from.revision } : {}),
  };
}

/**
 * `mine`, made from `from`, moved onto `to`: what was changed stays as
 * changed, every other property and setting is as `to` has it.
 */
function rebaseDraft(from: Draft, mine: Draft, to: Draft): Draft {
  const pick = <K extends keyof Draft>(key: K): Draft[K] =>
    same(mine[key], from[key]) ? to[key] : mine[key];
  const settings: Record<string, FormValue[string]> = { ...to.settings };
  for (const key of new Set([...Object.keys(from.settings), ...Object.keys(mine.settings)])) {
    if (same(mine.settings[key], from.settings[key])) continue;
    const value = mine.settings[key];
    if (value === undefined) delete settings[key];
    else settings[key] = value;
  }
  return {
    name: pick("name"),
    description: pick("description"),
    settings,
    access: mine.access,
    profiling: pick("profiling"),
    timeZone: pick("timeZone"),
    syncIntervalMinutes: pick("syncIntervalMinutes"),
    copyLimitGb: pick("copyLimitGb"),
    statementLimit: pick("statementLimit"),
    cacheTtlSeconds: pick("cacheTtlSeconds"),
    schemas: pick("schemas"),
    schemaTyping: mine.schemaTyping,
  };
}

/**
 * What differs between two reads of a source, by the labels the form shows;
 * the name, the description, and each setting but a secret with the
 * person's value (`yours`) and theirs where they are short text.
 */
function changedBetween(
  engine: Engine,
  before: DatasourceDetail,
  after: DatasourceDetail,
  yours: Pick<Draft, "name" | "description" | "settings">,
) {
  const labels: (string | ConflictChange)[] = [];
  if (before.name !== after.name) {
    labels.push({ label: t("Name"), values: shortValues(yours.name, after.name) });
  }
  if (before.description !== after.description) {
    labels.push({
      label: t("Description"),
      values: shortValues(yours.description, after.description),
    });
  }
  let connection = false;
  for (const control of formControls(engine.form)) {
    // A secret is never sent back: only whether one is stored can differ.
    const changed =
      control.kind === "secret"
        ? before.secrets[control.key]?.set !== after.secrets[control.key]?.set
        : !same(before.settings[control.key], after.settings[control.key]);
    if (changed) {
      labels.push(
        control.kind === "secret"
          ? control.label
          : {
              label: control.label,
              values: shortValues(yours.settings[control.key], after.settings[control.key]),
            },
      );
      connection = true;
    }
  }
  // A new revision with nothing to show replaced a secret with another.
  if (
    !connection &&
    before.settingsVersion !== after.settingsVersion &&
    before.timeZone === after.timeZone
  ) {
    labels.push(t("Connection settings"));
  }
  if (before.timeZone !== after.timeZone) labels.push(t("Database time zone"));
  if (before.syncIntervalMinutes !== after.syncIntervalMinutes) {
    labels.push(t("Sync tables and fields"));
  }
  if (before.profiling !== after.profiling) labels.push(t("Sample tables after each sync"));
  if (before.copyLimitGb !== after.copyLimitGb) labels.push(t("Largest copy (GB)"));
  if (before.cacheTtlSeconds !== after.cacheTtlSeconds) labels.push(t("Keep results"));
  if (before.statementLimit !== after.statementLimit) labels.push(t("Queries at once"));
  if (!same(before.schemas, after.schemas)) labels.push(t("Schemas"));
  return labels;
}

/** Where the last test stands. */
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

/** The source's own settings under "Advanced options", which an error about one of them opens. */
const ADVANCED_FIELDS = [
  "profiling",
  "timeZone",
  "syncIntervalMinutes",
  "copyLimitGb",
  "cacheTtlSeconds",
  "statementLimit",
  "schemas",
] as const;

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

/** Where pressing Connect, Save, or Test stands: whether it saves, and whether its save was sent. */
interface Pending {
  attempt: Attempt;
  /** Only a test: a change to anything but the settings leaves it standing. */
  testOnly: boolean;
  /** The save is on its way: the server may make it whatever happens here. */
  sent: boolean;
}

export function DatasourceForm({ engine, saved, onSaved, cancel }: DatasourceFormProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // The folders file sources may read, which the engines' answer carries (cached by the page).
  const engines = useQuery(enginesQuery());
  const [held, setHeld] = useState<Held>(() => ({ base: saved, draft: startDraft(engine, saved) }));
  const latest = useRef(held);
  latest.current = held;
  const attempts = useAttempts();
  const pending = useRef<Pending | null>(null);
  const save = useFormSave();
  const [tried, setTried] = useState(false);
  const [check, setCheck] = useState<Check>({ state: "idle" });
  const [server, setServer] = useState<ServerErrors>(NO_ERRORS);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [conflict, setConflict] = useState<{
    theirs: DatasourceDetail;
    changed: (string | ConflictChange)[];
  } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nameId = useId();
  const resultId = useId();

  const { base, draft } = held;
  const adding = base === undefined;
  const choices = useMemo(
    () =>
      choicesFor(
        {
          kind: "datasource",
          engine: engine.id,
          ...(base ? { saved: { id: base.id, revision: base.settingsVersion } } : {}),
        },
        engine.form,
        draft.settings,
        base?.secrets,
      ),
    [engine, base, draft.settings],
  );
  const changes = base ? changesOf(engine, base, draft) : null;
  const problems = numberProblems(engine, draft);
  // A number typed that cannot be sent is a change too: it is kept, and saving says why not.
  const numberTyped =
    base !== undefined &&
    NUMBER_KEYS.some(
      (key) => problems[key] !== undefined && draft[key] !== startDraft(engine, base)[key],
    );
  const dirty = changes
    ? Object.keys(changes).length > 0 || numberTyped
    : !same(draft, startDraft(engine, undefined));

  // Without changes, what a newer read of the source changed is taken, and the rest stays as it
  // was typed: a blank after a word is no change yet, and the next word may follow. With changes,
  // the draft stays on the read it started from.
  if (saved && base && mayMoveTo(base, saved) && !dirty && !save.saving) {
    const { access, schemaTyping } = draft;
    const taken = rebaseDraft(startDraft(engine, base), startDraft(engine, saved), draft);
    setHeld({ base: saved, draft: { ...taken, access, schemaTyping } });
  }

  const secrets = base?.secrets ?? {};
  const clientSettingErrors = tried ? validateForm(engine.form, draft.settings, secrets) : {};
  const settingErrors = { ...server.settings, ...clientSettingErrors };
  const nameError =
    tried && draft.name.trim() === "" ? t("Give the data source a name.") : server.fields.name;
  const fieldErrors: Record<string, string> = tried
    ? { ...server.fields, ...problems }
    : server.fields;

  /**
   * A change to the form ends a save that was not sent yet, since what it
   * would save is not this, and a test of settings that changed.
   */
  const changed = (settings: boolean) => {
    const current = pending.current;
    if (!current || current.sent || (current.testOnly && !settings)) return;
    attempts.end();
    pending.current = null;
    setCheck({ state: "idle" });
  };

  const change = (patch: Partial<Draft>) => {
    changed(false);
    setHeld((current) => ({ ...current, draft: { ...current.draft, ...patch } }));
    // What the server said about a field no longer holds once it changes.
    setServer((current) => {
      const fields = { ...current.fields };
      for (const key of Object.keys(patch)) delete fields[key];
      return { ...current, fields };
    });
  };

  const changeSettings = (settings: FormValue) => {
    const keys = new Set(
      [...Object.keys(settings), ...Object.keys(draft.settings)].filter(
        (key) => !same(settings[key], draft.settings[key]),
      ),
    );
    changed(true);
    setHeld((current) => ({ ...current, draft: { ...current.draft, settings } }));
    setServer((current) => ({
      ...current,
      settings: Object.fromEntries(
        Object.entries(current.settings).filter(([key]) => !keys.has(key)),
      ),
    }));
    // A test result is about the values it tried.
    setCheck({ state: "idle" });
  };

  /** Tests `settings` within `attempt`; true when it passed and the attempt still stands. */
  const runTest = async (attempt: Attempt, settings: FormValue, whileSaving: boolean) => {
    setCheck({ state: "testing", whileSaving });
    setServer(NO_ERRORS);
    setSaveError(null);
    try {
      const { version } = await call(
        datasourceRoutes.test,
        {
          body: {
            engine: engine.id,
            settings,
            ...(base ? { datasourceId: base.id } : {}),
          },
        },
        { signal: attempt.signal },
      );
      if (!attempt.current()) return false;
      setCheck({ state: "passed", version });
      return true;
    } catch (error) {
      if (!attempt.current() || isAbort(error)) return false;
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
      Object.keys(problems).length > 0 ||
      holdsUnreadNumber(formRef.current) ||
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
    if (pending.current?.sent || !ready()) return;
    const attempt = attempts.start();
    const mine: Pending = { attempt, testOnly: true, sent: false };
    pending.current = mine;
    void runTest(attempt, formValueToSubmit(engine.form, draft.settings), false).finally(() => {
      if (pending.current === mine) pending.current = null;
    });
  };

  /** A save someone else got ahead of: read what they saved, and ask. */
  const meetConflict = async (signal: AbortSignal, from: DatasourceDetail) => {
    const theirs = await call(datasourceRoutes.get, { params: { id: from.id } }, { signal });
    if (signal.aborted) return;
    queryClient.setQueryData(
      apiQuery(datasourceRoutes.get, { params: { id: from.id } }).queryKey,
      theirs,
    );
    setConflict({ theirs, changed: changedBetween(engine, from, theirs, draft) });
  };

  const submit = async (event?: FormEvent, anyway = false) => {
    event?.preventDefault();
    // One save at a time; a test or save not sent yet gives way to this one.
    if (pending.current?.sent || !ready()) return;
    const snapshot = latest.current;
    const attempt = attempts.start();
    const mine: Pending = { attempt, testOnly: false, sent: false };
    pending.current = mine;
    const finish = () => {
      if (pending.current === mine) pending.current = null;
    };
    const from = snapshot.base;
    const sentChanges = from ? changesOf(engine, from, snapshot.draft) : null;
    const settings = formValueToSubmit(engine.form, snapshot.draft.settings);
    const copyLimit = engine.synced ? numberOf("copyLimitGb", snapshot.draft) : null;
    const statements = numberOf("statementLimit", snapshot.draft);
    const testFirst = !anyway && (from === undefined || sentChanges?.settings !== undefined);
    setSaveError(null);
    if (testFirst && !(await runTest(attempt, settings, true))) return finish();
    if (!attempt.current()) return finish();

    let body: Update | null = null;
    if (from && sentChanges) {
      if (Object.keys(sentChanges).length === 0) return finish();
      body = basedOn(sentChanges, from);
    }

    mine.sent = true;
    const name = snapshot.draft.name.trim();
    const description = snapshot.draft.description.trim();
    const open = (id: string) => void navigate({ to: "/admin/datasources/$id", params: { id } });
    await save.run(
      () =>
        from && body
          ? call(datasourceRoutes.update, { params: { id: from.id }, body })
          : call(datasourceRoutes.create, {
              body: {
                name,
                description: description === "" ? null : description,
                engine: engine.id,
                settings,
                timeZone: snapshot.draft.timeZone,
                syncIntervalMinutes: snapshot.draft.syncIntervalMinutes,
                ...(typeof copyLimit === "number" ? { copyLimitGb: copyLimit } : {}),
                ...(typeof statements === "number" ? { statementLimit: statements } : {}),
                // Off is said: left out, the source would have the default.
                cacheTtlSeconds: snapshot.draft.cacheTtlSeconds,
                profiling: snapshot.draft.profiling,
                access: snapshot.draft.access,
                // Every schema unless some are chosen.
                ...(engine.capabilities.schemas && schemasOf(snapshot.draft)
                  ? { schemas: schemasOf(snapshot.draft) }
                  : {}),
              },
            }),
      {
        take: (detail) => {
          void invalidateDatasources(queryClient);
          // The answer is to what was sent: changes made since stay changes, on top of it.
          const onto = (current: Draft) => {
            const next = startDraft(engine, detail);
            return current === snapshot.draft ? next : rebaseDraft(snapshot.draft, current, next);
          };
          setHeld((current) => ({ base: detail, draft: onto(current.draft) }));
          setTried(false);
          setCheck({ state: "idle" });
          unsaved.current =
            Object.keys(changesOf(engine, detail, onto(latest.current.draft))).length > 0;
        },
        saved: (detail) => onSaved(detail, unsaved.current),
        failed: async (error, signal) => {
          if (from && isNoviError(error) && error.code === "conflict") {
            setCheck({ state: "idle" });
            try {
              await meetConflict(signal, from);
            } catch (unread) {
              if (!isAbort(unread)) setSaveError(unread);
            }
            return;
          }
          setSaveError(error);
          setServer(serverErrors(error, engine.form));
        },
        left: from
          ? {
              saved: (detail) => t("Saved “{name}”", { name: detail.name }),
              open: (detail) => open(detail.id),
              failed: t("Novi could not save “{name}”", { name: from.name }),
              back: () => open(from.id),
            }
          : {
              saved: (detail) => t("Connected “{name}”", { name: detail.name }),
              open: (detail) => open(detail.id),
              failed: t("Novi could not connect “{name}”", { name }),
            },
      },
    );
    finish();
  };

  // Read when someone leaves, which can be before the screen draws again after a save.
  const unsaved = useRef(false);
  unsaved.current = dirty;
  const blocker = useBlocker({
    shouldBlockFn: () => unsaved.current,
    enableBeforeUnload: () => unsaved.current,
    withResolver: true,
  });

  const saving = save.saving || (check.state === "testing" && check.whileSaving);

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

      {engine.synced &&
      !engine.synced.managedFiles &&
      (engines.data?.syncLoopback.length ?? 0) > 0 ? (
        // The operator opened places on the server's own machine: whoever adds a source should know.
        <p className="ds-form__caution">
          {t(
            "This installation lets synced sources reach {places} on its own machine over plain http, for trying Novi against a stand-in.",
            { places: engines.data?.syncLoopback.join(", ") ?? "" },
          )}
        </p>
      ) : null}

      {engine.capabilities.readOnly === "none" ? (
        // This engine cannot be held to reading, so the account is what keeps the data safe.
        <p className="ds-form__caution">{t("Give Novi an account that can only read.")}</p>
      ) : null}

      <Form
        spec={engine.form}
        choices={choices}
        value={draft.settings}
        onChange={changeSettings}
        secrets={secrets}
        errors={settingErrors}
        disabled={save.saving}
        advanced={
          <AdvancedSettings
            choices={choices}
            disabled={save.saving}
            engine={engine}
            draft={draft}
            change={change}
            errors={fieldErrors}
          />
        }
        advancedInvalid={ADVANCED_FIELDS.some((key) => fieldErrors[key] !== undefined)}
        serverFolders={engines.data?.fileRoots}
      >
        {adding ? (
          <RadioGroup
            legend={t("Who may use it")}
            value={draft.access}
            onValueChange={(value) => change({ access: value as InitialAccess })}
            options={accessChoices()}
            disabled={save.saving}
          />
        ) : null}
      </Form>

      <div className="ds-form__result" id={resultId}>
        <CheckResult
          check={check}
          saving={save.saving}
          saveError={saveError}
          adding={adding}
          onSaveAnyway={() => void submit(undefined, true)}
        />
      </div>

      <div className="ds-form__actions" data-toast-clear="">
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

      <ConflictDialog
        open={conflict !== null}
        title={t("Someone else changed this data source")}
        changed={conflict?.changed}
        onClose={() => setConflict(null)}
        onTakeTheirs={() => {
          if (!conflict) return;
          setHeld({ base: conflict.theirs, draft: startDraft(engine, conflict.theirs) });
        }}
        onKeepMine={() => {
          if (!conflict) return;
          setHeld((current) => ({
            base: conflict.theirs,
            draft: rebaseDraft(
              startDraft(engine, current.base),
              current.draft,
              startDraft(engine, conflict.theirs),
            ),
          }));
        }}
      />

      <LeaveDialog
        blocker={blocker}
        sent={save.saving}
        unsaved={dirty}
        lost={t("What you typed in this form will be lost.")}
        onLeave={() => {
          changed(true);
          save.leave();
        }}
      />
    </form>
  );
}

/**
 * What most people never change: sampling, the time zone, how often to
 * sync, how long results are kept, how many queries run at once, and,
 * where the engine has schemas, which ones to read.
 */
function AdvancedSettings({
  choices,
  disabled,
  engine,
  draft,
  change,
  errors,
}: {
  engine: Engine;
  choices: AskForChoices;
  disabled: boolean;
  draft: Draft;
  change: (patch: Partial<Draft>) => void;
  errors: Record<string, string>;
}) {
  const schemaRows = useMemo(
    () => draft.schemas.map((name) => ({ name, detail: "" })),
    [draft.schemas],
  );
  const zones = useMemo(
    () => [
      {
        // Not UTC chosen, which would count this source's reports in UTC too.
        value: "",
        label: t("Not set"),
        description: t(
          "Times without a zone are read as UTC, and reports use the site's time zone.",
        ),
      },
      ...timeZones().map((zone) => ({
        value: zone,
        label: zone.replaceAll("_", " "),
        keywords: zone,
      })),
    ],
    [],
  );
  return (
    <>
      <Switch checked={draft.profiling} onCheckedChange={(profiling) => change({ profiling })}>
        {t("Sample tables after each sync")}
      </Switch>
      {/* A source Novi copies keeps its times as instants: there is no zone to read them in. */}
      {engine.synced ? null : (
        <Field label={t("Database time zone")} error={errors.timeZone}>
          <Combobox
            value={draft.timeZone ?? ""}
            onValueChange={(zone) => change({ timeZone: zone === "" ? null : zone })}
            options={zones}
            searchLabel={t("Search time zones")}
            emptyText={t("No time zone matches.")}
          />
        </Field>
      )}
      {engine.synced?.managedFiles ? null : (
        <Field
          label={engine.synced ? t("Sync its data") : t("Sync tables and fields")}
          error={errors.syncIntervalMinutes}
        >
          <Select
            value={String(draft.syncIntervalMinutes)}
            onValueChange={(value) => change({ syncIntervalMinutes: Number(value) })}
            options={syncIntervalChoices(
              draft.syncIntervalMinutes,
              engine.synced?.minIntervalMinutes,
            )}
          />
        </Field>
      )}
      {engine.synced ? (
        <Field label={t("Largest copy (GB)")} error={errors.copyLimitGb}>
          <TextField
            value={draft.copyLimitGb}
            onChange={(event) => change({ copyLimitGb: event.target.value })}
            inputMode="numeric"
            autoComplete="off"
            placeholder={String(DEFAULT_COPY_LIMIT_GB)}
          />
        </Field>
      ) : null}
      <Field label={t("Keep results")} error={errors.cacheTtlSeconds}>
        <Select
          value={resultLifetimeChoice(draft.cacheTtlSeconds)}
          onValueChange={(choice) => change({ cacheTtlSeconds: resultLifetimeOf(choice) })}
          options={resultLifetimeChoices(draft.cacheTtlSeconds)}
        />
      </Field>
      <Field label={t("Queries at once")} error={errors.statementLimit}>
        <TextField
          value={draft.statementLimit}
          onChange={(event) => change({ statementLimit: event.target.value })}
          inputMode="numeric"
          autoComplete="off"
          placeholder={String(engine.defaultStatementLimit)}
        />
      </Field>
      {engine.schemaChoices ? (
        <Field label={t("Schemas")} error={errors.schemas}>
          <ListedChoices
            list={engine.schemaChoices}
            ask={choices}
            format={SCHEMAS}
            rows={schemaRows}
            listLabel={t("Schemas Novi reads")}
            placeholder={t("All schemas")}
            disabled={disabled}
            onChange={(rows) => change({ schemas: rows.map((row) => row.name) })}
          />
        </Field>
      ) : engine.capabilities.schemas ? (
        <Field label={t("Schemas")} help={t("Enter adds another schema.")} error={errors.schemas}>
          <Entries
            lines
            entries={draft.schemas.map((text) => ({ key: text, text }))}
            typing={draft.schemaTyping}
            onTyping={(schemaTyping) => change({ schemaTyping })}
            onAdd={() => change({ schemas: schemasOf(draft) ?? [], schemaTyping: "" })}
            onRemove={(key) => change({ schemas: draft.schemas.filter((name) => name !== key) })}
            listLabel={t("Schemas Novi reads")}
            removeLabel={(schema) => t("Remove {schema}", { schema })}
            field={{
              placeholder: draft.schemas.length > 0 ? t("Another schema") : t("All schemas"),
            }}
          />
        </Field>
      ) : null}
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
