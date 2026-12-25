import {
  type GroupSummary,
  isNoviError,
  type ProviderCheck,
  type SignInProvider,
  type SignInProviderKind,
  signInProviderRoutes,
} from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { call } from "../../../api/index.ts";
import {
  type Attempt,
  type ConflictChange,
  ConflictDialog,
  isAbort,
  useAttempts,
} from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  Field,
  Form,
  formValueToSubmit,
  Notice,
  serverFieldErrors,
  TextField,
  validateForm,
} from "../../../ui/index.ts";
import { choicesFor } from "../choices.ts";
import { CallbackAddress } from "./CallbackAddress.tsx";
import { invalidateSignIn, providerQuery } from "./data.ts";
import {
  changedBetween,
  changesOf,
  draftOf,
  type ProviderDraft,
  rebaseDraft,
  rowKey,
  ruleErrors,
  rulesReady,
} from "./draft.ts";
import { Rules } from "./Rules.tsx";

/**
 * Adding or changing a sign-in provider: the callback address to register
 * first, for one that sends people away and back; its name; its kind's
 * own settings form (drawn from the form the kind declares, never written
 * per kind); and, once it exists, who gets in and what it gives them.
 *
 * What it holds to:
 * - The draft and the read it was started from move together. With
 *   changes, a newer read changes neither: saving names the revision the
 *   draft started from, the server refuses one based on an older one, and
 *   the person sees what the other person changed and takes theirs or
 *   keeps theirs on top. Without changes, a newer read is taken.
 * - Save takes one snapshot of the form and sends it; what is typed while
 *   it is on its way stays a change on top of what was saved.
 * - A secret is never shown: left alone it is kept, typed it is replaced.
 * - Check asks the provider about itself with the settings as typed; a
 *   change to them drops what it found, and so does another revision taken
 *   into the form, with a check still on its way.
 * - Leaving the screen ends what was pending.
 */

/** What a provider's page can do with what a trial found: add mappings to the draft. */
export interface TrialTools {
  /** Whether the form holds changes not saved, which a trial would not use. */
  dirty: boolean;
  addGroupMapping: (claim: string, value: string, groupId: string) => void;
  addAttributeMapping: (claim: string, attribute: string) => void;
}

export interface ProviderFormProps {
  kind: SignInProviderKind;
  /** The saved provider, when changing one; absent when adding one. */
  saved?: SignInProvider | undefined;
  /** The groups a claim can put people in. */
  groups: readonly GroupSummary[];
  onSaved: (provider: SignInProvider) => void;
  /** A way out beside the buttons. */
  cancel?: ReactNode;
  /** What a trial of the saved provider shows, under the form. */
  trial?: (tools: TrialTools) => ReactNode;
}

interface Held {
  base: SignInProvider | undefined;
  draft: ProviderDraft;
}

type CheckState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "done"; result: ProviderCheck }
  | { state: "failed"; error: unknown };

const IDLE: CheckState = { state: "idle" };

export function ProviderForm({ kind, saved, groups, onSaved, cancel, trial }: ProviderFormProps) {
  const queryClient = useQueryClient();
  const adding = saved === undefined;
  const spec = kind.form;
  const [held, setHeld] = useState<Held>(() => ({ base: saved, draft: draftOf(spec, saved) }));
  const latest = useRef(held);
  latest.current = held;
  const saves = useAttempts();
  const checks = useAttempts();
  const sending = useRef<Attempt | null>(null);
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);
  /** The last check, and the revision of the saved provider it was over; none when adding one. */
  const [checked, setChecked] = useState<{ over: number | undefined; now: CheckState }>({
    over: undefined,
    now: IDLE,
  });
  const [saveError, setSaveError] = useState<unknown>(null);
  const [conflict, setConflict] = useState<{
    theirs: SignInProvider;
    changed: (string | ConflictChange)[];
  } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const formRef = useRef<HTMLFormElement>(null);
  const resultId = useId();

  const { base, draft } = held;
  const revision = base?.revision;
  const check = checked.over === revision ? checked.now : IDLE;
  // Over another revision, a check on its way is not of the settings the form shows.
  useEffect(() => () => checks.end(), [revision, checks]);
  const choices = useMemo(
    () =>
      choicesFor(
        {
          kind: "provider",
          type: kind.type,
          ...(base ? { saved: { id: base.id, revision: base.revision } } : {}),
        },
        spec,
        draft.settings,
        base?.secrets,
      ),
    [kind.type, spec, base, draft.settings],
  );
  const changes = base ? changesOf(spec, base, draft) : null;
  const dirty = changes
    ? Object.keys(changes).length > 0
    : draft.name.trim() !== "" ||
      JSON.stringify(formValueToSubmit(spec, draft.settings)) !==
        JSON.stringify(formValueToSubmit(spec, draftOf(spec).settings));

  // Without changes, a newer read of the provider is taken; with changes, the draft stays on the
  // read it started from.
  if (saved !== undefined && base !== undefined && saved !== base && !dirty && !saving) {
    setHeld({ base: saved, draft: draftOf(spec, saved) });
  }

  const secrets = base?.secrets ?? {};
  const server =
    isNoviError(saveError) && saveError.code === "invalid-request"
      ? serverFieldErrors(saveError.details, "body.settings")
      : {};
  const settingErrors = {
    ...server,
    ...(tried ? validateForm(spec, draft.settings, secrets) : {}),
  };
  const nameError = tried && draft.name.trim() === "" ? t("Give the provider a name.") : undefined;
  const rules = ruleErrors(draft);
  const shownRules = tried ? rules : { groups: new Map(), attributes: new Map() };

  const change = (patch: Partial<ProviderDraft>) =>
    setHeld((current) => ({ ...current, draft: { ...current.draft, ...patch } }));

  const changeSettings = (settings: ProviderDraft["settings"]) => {
    checks.end();
    setChecked({ over: revision, now: IDLE });
    change({ settings });
  };

  const runCheck = () => {
    const attempt = checks.start();
    const setCheck = (now: CheckState) => setChecked({ over: revision, now });
    setCheck({ state: "checking" });
    call(
      signInProviderRoutes.check,
      {
        body: {
          type: kind.type,
          settings: formValueToSubmit(spec, draft.settings),
          // Its stored secrets stand in for those left alone.
          ...(base ? { saved: { id: base.id, revision: base.revision } } : {}),
        },
      },
      { signal: attempt.signal },
    ).then(
      (result) => {
        if (attempt.current()) setCheck({ state: "done", result });
      },
      (error: unknown) => {
        if (attempt.current() && !isAbort(error)) setCheck({ state: "failed", error });
      },
    );
  };

  /** Checks what is typed, marking what is missing; focuses the first problem. */
  const ready = (): boolean => {
    setTried(true);
    const missing =
      draft.name.trim() === "" ||
      Object.keys(validateForm(spec, draft.settings, secrets)).length > 0 ||
      (!adding && !rulesReady(rules));
    if (missing) {
      window.setTimeout(() => {
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      }, 0);
    }
    return !missing;
  };

  /** Someone else saved first: read what they saved, and ask. */
  const meetConflict = async (attempt: Attempt, from: SignInProvider) => {
    const theirs = await call(
      signInProviderRoutes.get,
      { params: { id: from.id } },
      { signal: attempt.signal },
    );
    if (!attempt.current()) return;
    queryClient.setQueryData(providerQuery(from.id).queryKey, theirs);
    setConflict({ theirs, changed: changedBetween(spec, from, theirs, draft) });
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    // One save at a time: pressing again while one is on its way does nothing.
    if (sending.current?.current() || !ready()) return;
    const snapshot = latest.current;
    const from = snapshot.base;
    const sent = from ? changesOf(spec, from, snapshot.draft) : null;
    if (sent && Object.keys(sent).length === 0) return;
    const attempt = saves.start();
    sending.current = attempt;
    setSaving(true);
    setSaveError(null);
    try {
      const provider =
        from && sent
          ? await call(
              signInProviderRoutes.update,
              { params: { id: from.id }, body: { revision: from.revision, ...sent } },
              { signal: attempt.signal },
            )
          : await call(
              signInProviderRoutes.create,
              {
                body: {
                  type: kind.type,
                  slug: kind.slug,
                  name: snapshot.draft.name.trim(),
                  settings: formValueToSubmit(spec, snapshot.draft.settings),
                },
              },
              { signal: attempt.signal },
            );
      void invalidateSignIn(queryClient);
      if (!attempt.current()) return;
      queryClient.setQueryData(providerQuery(provider.id).queryKey, provider);
      // The answer is to what was sent: changes made since stay changes, on top of it.
      setHeld((current) => {
        const next = draftOf(spec, provider);
        return {
          base: provider,
          draft:
            current.draft === snapshot.draft
              ? next
              : rebaseDraft(draftOf(spec, from), current.draft, next),
        };
      });
      setTried(false);
      onSaved(provider);
    } catch (error) {
      if (!attempt.current() || isAbort(error)) return;
      if (from && isNoviError(error) && error.code === "conflict") {
        // Someone else's save, or a name another provider has: read it again to tell which.
        const fresh = await call(
          signInProviderRoutes.get,
          { params: { id: from.id } },
          { signal: attempt.signal },
        ).catch(() => null);
        if (!attempt.current()) return;
        if (fresh && fresh.revision !== from.revision) {
          await meetConflict(attempt, from);
          return;
        }
      }
      setSaveError(error);
    } finally {
      if (attempt.current()) {
        sending.current = null;
        setSaving(false);
      }
    }
  };

  // Read when someone leaves, which can be before the screen draws again after a save.
  const unsaved = useRef(false);
  unsaved.current = dirty && !saving;
  const blocker = useBlocker({
    shouldBlockFn: () => unsaved.current,
    enableBeforeUnload: () => unsaved.current,
    withResolver: true,
  });

  const tools: TrialTools = {
    dirty,
    addGroupMapping: (claim, value, groupId) =>
      setHeld((current) => ({
        ...current,
        draft: {
          ...current.draft,
          groupMappings: [
            ...current.draft.groupMappings.filter(
              (row) => row.claim !== "" || row.value !== "" || row.groupId !== "",
            ),
            { key: rowKey(), claim, value, groupId },
          ],
        },
      })),
    addAttributeMapping: (claim, attribute) =>
      setHeld((current) => ({
        ...current,
        draft: {
          ...current.draft,
          attributeMappings: [
            ...current.draft.attributeMappings.filter(
              (row) => row.claim !== "" || row.attribute !== "",
            ),
            { key: rowKey(), claim, attribute },
          ],
        },
      })),
  };

  const callbackUrl = base ? base.callbackUrl : kind.callbackUrl;
  return (
    <>
      <form
        ref={formRef}
        className="signin-form"
        onSubmit={(event) => void submit(event)}
        noValidate
      >
        {callbackUrl === null ? null : <CallbackAddress url={callbackUrl} />}
        <Field label={t("Name")} error={nameError} required>
          <TextField
            value={draft.name}
            onChange={(event) => change({ name: event.target.value })}
            autoComplete="off"
            maxLength={255}
            placeholder={t("Okta")}
          />
        </Field>
        <Form
          spec={spec}
          choices={choices}
          value={draft.settings}
          onChange={changeSettings}
          secrets={secrets}
          errors={settingErrors}
          disabled={saving}
        />
        <div className="signin-form__result" id={resultId}>
          <CheckResult check={check} />
        </div>
        {base ? (
          <Rules
            draft={draft}
            change={change}
            providerName={draft.name.trim() || base.name}
            groups={groups}
            errors={shownRules}
          />
        ) : null}
        {saveError ? (
          <Notice
            tone="danger"
            role="alert"
            title={
              adding ? t("Novi could not add this provider") : t("Novi could not save the changes")
            }
          >
            {saveError instanceof Error ? saveError.message : t("Try again.")}
          </Notice>
        ) : null}
        <div className="signin-form__actions">
          {cancel}
          <Button
            onClick={runCheck}
            loading={check.state === "checking"}
            aria-describedby={resultId}
          >
            {t("Check")}
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!adding && !dirty}>
            {adding ? t("Add provider") : t("Save changes")}
          </Button>
        </div>
      </form>

      {base && trial ? trial(tools) : null}

      <ConflictDialog
        open={conflict !== null}
        title={t("Someone else changed this provider")}
        changed={conflict?.changed}
        onClose={() => setConflict(null)}
        onTakeTheirs={() => {
          if (!conflict) return;
          setHeld({ base: conflict.theirs, draft: draftOf(spec, conflict.theirs) });
        }}
        onKeepMine={() => {
          if (!conflict) return;
          setHeld((current) => ({
            base: conflict.theirs,
            draft: rebaseDraft(
              draftOf(spec, current.base),
              current.draft,
              draftOf(spec, conflict.theirs),
            ),
          }));
        }}
      />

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
    </>
  );
}

/** What the last check found, in place under the form, announced as it changes. */
function CheckResult({ check }: { check: CheckState }) {
  switch (check.state) {
    case "idle":
      return <div role="status" />;
    case "checking":
      return (
        <div className="signin-checking" role="status">
          {t("Checking the provider…")}
        </div>
      );
    case "done":
      return check.result.ok ? (
        <Notice tone="success" role="status" title={t("Novi can use this provider")} />
      ) : (
        <Notice tone="danger" role="alert" title={t("Novi cannot use this provider")}>
          {check.result.problem}
        </Notice>
      );
    case "failed":
      return (
        <Notice tone="danger" role="alert" title={t("Novi could not check the provider")}>
          {check.error instanceof Error ? check.error.message : t("Try again.")}
        </Notice>
      );
  }
}
