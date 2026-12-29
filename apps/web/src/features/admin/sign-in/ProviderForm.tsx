import {
  type GroupSummary,
  isNoviError,
  type NoviError,
  type ProviderCheck,
  SETTINGS_UNUSABLE,
  type SignInProvider,
  type SignInProviderKind,
  signInProviderRoutes,
} from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { call } from "../../../api/index.ts";
import { mayMoveTo } from "../../../app/drafts.ts";
import {
  type ConflictChange,
  ConflictDialog,
  isAbort,
  LeaveDialog,
  useAttempts,
  useFormSave,
} from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  Field,
  Form,
  formValueToSubmit,
  holdsUnreadNumber,
  Notice,
  serverFieldErrors,
  TextField,
  validateForm,
} from "../../../ui/index.ts";
import { choicesFor } from "../choices.ts";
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
import { RegistrationFields } from "./RegistrationFields.tsx";
import { Rules } from "./Rules.tsx";

/**
 * Adding or changing a sign-in provider: what to register at the provider
 * first, for a kind that is told of Novi; its name; its kind's own settings
 * form (drawn from the form the kind declares, never written per kind);
 * and, once it exists, who gets in and what it gives them.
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
 * - Settings no one could sign in with, over ones people can, are saved
 *   only once the person was told so by the server and said to: what they
 *   confirm is what was sent.
 * - Leaving with changes asks first, during a save too, and ends what was
 *   pending; how a save already sent ended is said where the person went
 *   (`useFormSave`).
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
  /** `left`: whether the form holds a change made since the save was sent, to be saved yet. */
  onSaved: (provider: SignInProvider, left: boolean) => void;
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
  const navigate = useNavigate();
  const spec = kind.form;
  const [held, setHeld] = useState<Held>(() => ({ base: saved, draft: draftOf(spec, saved) }));
  const latest = useRef(held);
  latest.current = held;
  const { run, saving, leave } = useFormSave();
  const checks = useAttempts();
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
  /** What was sent of settings no one could sign in with, and the server's words for why. */
  const [unusable, setUnusable] = useState<{ sent: Held; name: string; why: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const resultId = useId();

  const { base, draft } = held;
  const adding = base === undefined;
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

  // Without changes, what a newer read of the provider changed is taken, and the rest stays as it
  // was typed: a blank after a word is no change yet. With changes, the draft stays on the read it
  // started from.
  if (saved && base && mayMoveTo(base, saved) && !dirty && !saving) {
    setHeld({
      base: saved,
      draft: rebaseDraft(draftOf(spec, base), draftOf(spec, saved), draft),
    });
  }

  const secrets = base?.secrets ?? {};
  // Beside the setting it is about: one the kind named, or a part of the body that was refused.
  const server: Record<string, string> = {};
  if (isNoviError(saveError) && saveError.code === "invalid-request") {
    Object.assign(server, serverFieldErrors(saveError.details, "body.settings"));
    const named = saveError.details?.field;
    if (typeof named === "string") server[named] = saveError.message;
  }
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
      holdsUnreadNumber(formRef.current) ||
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
  const meetConflict = async (signal: AbortSignal, from: SignInProvider) => {
    const theirs = await call(signInProviderRoutes.get, { params: { id: from.id } }, { signal });
    if (signal.aborted) return;
    queryClient.setQueryData(providerQuery(from.id).queryKey, theirs);
    setConflict({ theirs, changed: changedBetween(spec, from, theirs, draft) });
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || !ready()) return;
    await save(latest.current);
  };

  /** Saves the form as it was in `snapshot`; `evenIfUnusable` once the person was told of it. */
  const save = async (snapshot: Held, evenIfUnusable = false) => {
    const from = snapshot.base;
    const sent = from ? changesOf(spec, from, snapshot.draft) : null;
    if (sent && Object.keys(sent).length === 0) return;
    setSaveError(null);
    const name = snapshot.draft.name.trim();
    const open = (id: string) =>
      void navigate({ to: "/admin/sign-in/$id", params: { id }, search: {} });
    await run(
      () =>
        from && sent
          ? call(signInProviderRoutes.update, {
              params: { id: from.id },
              body: {
                revision: from.revision,
                ...sent,
                ...(evenIfUnusable ? { evenIfUnusable } : {}),
              },
            })
          : call(signInProviderRoutes.create, {
              body: {
                type: kind.type,
                slug: kind.slug,
                name,
                settings: formValueToSubmit(spec, snapshot.draft.settings),
              },
            }),
      {
        take: (provider) => {
          void invalidateSignIn(queryClient);
          queryClient.setQueryData(providerQuery(provider.id).queryKey, provider);
          // The answer is to what was sent, and can hold other settings than it (a kind that read
          // them from a document): changes made since stay changes, on top of it.
          const onto = (current: ProviderDraft) => {
            const next = draftOf(spec, provider);
            return current === snapshot.draft ? next : rebaseDraft(snapshot.draft, current, next);
          };
          setHeld((current) => ({ base: provider, draft: onto(current.draft) }));
          setTried(false);
          unsaved.current =
            Object.keys(changesOf(spec, provider, onto(latest.current.draft))).length > 0;
        },
        saved: (provider) => onSaved(provider, unsaved.current),
        failed: async (error, signal) => {
          if (from && isUnusable(error)) {
            setUnusable({ sent: snapshot, name: from.name, why: error.message });
            return;
          }
          if (from && isNoviError(error) && error.code === "conflict") {
            // Someone else's save, or a name another provider has: read it again to tell which.
            const fresh = await call(
              signInProviderRoutes.get,
              { params: { id: from.id } },
              { signal },
            ).catch(() => null);
            if (signal.aborted) return;
            if (fresh && fresh.revision !== from.revision) {
              await meetConflict(signal, from);
              return;
            }
          }
          setSaveError(error);
        },
        left: from
          ? {
              saved: (provider) => t("Saved {name}", { name: provider.name }),
              open: (provider) => open(provider.id),
              failed: t("Novi could not save {name}", { name: from.name }),
              back: () => open(from.id),
            }
          : {
              saved: (provider) => t("Added {name}", { name: provider.name }),
              open: (provider) => open(provider.id),
              failed: t("Novi could not add {name}", { name }),
            },
      },
    );
  };

  // Read when someone leaves, which can be before the screen draws again after a save.
  const unsaved = useRef(false);
  unsaved.current = dirty;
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

  return (
    <>
      <form
        ref={formRef}
        className="signin-form"
        onSubmit={(event) => void submit(event)}
        noValidate
      >
        <RegistrationFields registration={base?.registration ?? kind.registration} />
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
        open={unusable !== null}
        onOpenChange={(open) => {
          if (!open) setUnusable(null);
        }}
        title={t("Save {name} so that no one can sign in through it?", {
          name: unusable?.name ?? "",
        })}
        description={unusable?.why}
        confirmLabel={t("Save anyway")}
        tone="danger"
        onConfirm={() => {
          // Its progress and how it ends are the form's, as of any save.
          if (unusable) void save(unusable.sent, true);
        }}
      />

      <LeaveDialog
        blocker={blocker}
        sent={saving}
        unsaved={dirty}
        lost={t("What you typed in this form will be lost.")}
        onLeave={leave}
      />
    </>
  );
}

/** Whether a save was refused because no one could sign in with its settings (`SETTINGS_UNUSABLE`). */
function isUnusable(error: unknown): error is NoviError {
  if (!isNoviError(error)) return false;
  const { details } = error;
  return (
    typeof details === "object" &&
    details !== null &&
    "reason" in details &&
    details.reason === SETTINGS_UNUSABLE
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
