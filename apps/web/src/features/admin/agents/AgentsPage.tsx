import "./agents.css";
import {
  type AccessToken,
  type AgentBudget,
  type AgentRequestLimit,
  type AgentSettings,
  type AgentSettingsRead,
  agentAdminRoutes,
  isNoviError,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { apiKey, apiQuery, call, keptRead, useListParts } from "../../../api/index.ts";
import { keepFieldChangesSince, mayMoveTo, sameValue } from "../../../app/drafts.ts";
import { ConflictDialog, LeaveDialog, useFormSave } from "../../../app/saving.tsx";
import { useUnread } from "../../../app/shell/Page.tsx";
import { t } from "../../../i18n/index.ts";
import {
  AdvancedOptions,
  Button,
  Checkbox,
  ConfirmDialog,
  DialogError,
  ErrorState,
  Field,
  FieldSet,
  Loading,
  LoadMore,
  NoAccess,
  NumberField,
  PageHeader,
  RadioGroup,
  SkeletonText,
  Switch,
  serverFieldErrors,
  useToast,
} from "../../../ui/index.ts";
import { abilitiesOf, appOf, endingWords, lastUseOf, limitsOf } from "../../account/Tokens.tsx";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { isForbidden } from "../people/data.ts";
import { useReadListsAgain } from "./lists.ts";
import { RegisteredApps } from "./RegisteredApps.tsx";

/**
 * Agents: whether they may connect, which apps may, what their results may
 * hold, their budgets and tokens' lifetimes; the apps registered by hand;
 * and everyone's tokens and connected apps, each ended here.
 */
export function AgentsPage() {
  const settings = useQuery(apiQuery(agentAdminRoutes.settings));
  const kept = keptRead(settings);
  return (
    <AdminScreen
      area="agents"
      title={t("Agents")}
      crumbs={[t("Agents")]}
      width="narrow"
      unread={kept.unread}
    >
      <PageHeader title={t("Agents")} />
      {kept.state === "pending" ? (
        <Loading label={t("Loading the settings")}>
          <SkeletonText lines={6} />
        </Loading>
      ) : kept.state === "lost" ? (
        isForbidden(kept.error) ? (
          <NoAccess what={t("agents")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the settings")}
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
          />
        )
      ) : (
        <>
          <AgentsForm saved={kept.data} />
          {kept.data.signingIn ? <RegisteredApps /> : null}
          <EveryonesTokens />
        </>
      )}
    </AdminScreen>
  );
}

/** A number of a budget as the form holds it: null while the field is empty. */
type Held<T> = { [K in keyof T]: T[K] extends number ? number | null : T[K] };
type HeldBudget = Held<AgentBudget>;
interface HeldSettings
  extends Omit<Held<AgentSettings>, "tokenBudget" | "personBudget" | "requestsPerMinute"> {
  tokenBudget: HeldBudget;
  personBudget: HeldBudget;
  requestsPerMinute: Held<AgentRequestLimit>;
}

const MB = 1_000_000;

/** Whether every number is given. */
function complete(held: HeldSettings): held is AgentSettings {
  const numbers = [
    held.rowsPerCall,
    held.tokenDefaultDays,
    held.tokenMaxDays,
    held.requestsPerMinute.token,
    held.requestsPerMinute.person,
    ...[held.tokenBudget, held.personBudget].flatMap((budget) => [
      budget.calls,
      budget.statements,
      budget.rows,
      budget.bytes,
    ]),
  ];
  return numbers.every((value) => value !== null);
}

/**
 * `held`, changed since `from`, moved onto `to`: what was changed here
 * stays as changed, a budget's numbers and the limits on requests each by
 * itself, and everything else is as `to` has it.
 */
function movedOnto(from: HeldSettings, held: HeldSettings, to: HeldSettings): HeldSettings {
  return {
    ...keepFieldChangesSince(from, held, to),
    tokenBudget: keepFieldChangesSince(from.tokenBudget, held.tokenBudget, to.tokenBudget),
    personBudget: keepFieldChangesSince(from.personBudget, held.personBudget, to.personBudget),
    requestsPerMinute: keepFieldChangesSince(
      from.requestsPerMinute,
      held.requestsPerMinute,
      to.requestsPerMinute,
    ),
  };
}

/**
 * The settings as a form. While it holds changes it keeps the read it was
 * started from, and saving names that read's revision: when someone else
 * changed them since, the server refuses, and the person chooses whose
 * changes to keep.
 */
function AgentsForm({ saved }: { saved: AgentSettingsRead }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { run, saving, leave } = useFormSave();
  const [base, setBase] = useState(saved);
  const [draft, setDraft] = useState<HeldSettings>(saved.settings);
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [theirs, setTheirs] = useState<AgentSettingsRead | null>(null);
  const dirty = !sameValue(draft, base.settings);
  if (!dirty && !saving && mayMoveTo(base, saved)) {
    setBase(saved);
    setDraft(saved.settings);
  }

  const key = apiQuery(agentAdminRoutes.settings).queryKey;
  const cache = (read: AgentSettingsRead) => {
    queryClient.setQueryData(key, read);
    return queryClient.getQueryData(key) ?? read;
  };
  const open = () => void navigate({ to: "/admin/agents" });
  const save = (from: AgentSettingsRead, sent: AgentSettings) => {
    setError(null);
    return run(
      () =>
        call(agentAdminRoutes.updateSettings, {
          body: { revision: from.revision, settings: sent },
        }),
      {
        take: (next) => {
          const now = cache(next);
          setBase(now);
          // What was sent is saved; what changed since it was sent stays a change.
          setDraft((current) => keepFieldChangesSince<HeldSettings>(sent, current, now.settings));
          void queryClient.invalidateQueries({ queryKey: apiKey(agentAdminRoutes.tokens) });
        },
        saved: () => toast({ tone: "success", title: t("Saved") }),
        failed: async (caught, signal) => {
          if (isNoviError(caught) && caught.code === "conflict") {
            const now = await call(agentAdminRoutes.settings, undefined, { signal }).catch(
              () => null,
            );
            if (signal.aborted) return;
            if (now) {
              setTheirs(cache(now));
              return;
            }
          }
          setError(caught);
        },
        left: {
          saved: () => t("Saved the settings for agents"),
          open,
          failed: t("Novi could not save the settings for agents"),
          back: open,
        },
      },
    );
  };

  const server =
    isNoviError(error) && error.code === "invalid-request"
      ? serverFieldErrors(error.details, "body.settings")
      : {};
  const missing = (value: number | null) =>
    tried && value === null ? t("A number is needed.") : undefined;
  const longest =
    draft.tokenDefaultDays !== null &&
    draft.tokenMaxDays !== null &&
    draft.tokenDefaultDays > draft.tokenMaxDays
      ? t("No longer than the longest.")
      : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (!dirty || !complete(draft) || longest) return;
    void save(base, draft);
  };
  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });

  const budget = (whose: "tokenBudget" | "personBudget", legend: string) => {
    const held = draft[whose];
    const set = (change: Partial<HeldBudget>) =>
      setDraft({ ...draft, [whose]: { ...held, ...change } });
    return (
      <FieldSet legend={legend}>
        <div className="agents-form__budget">
          <Field label={t("Tool calls")} error={missing(held.calls)}>
            <NumberField
              value={held.calls}
              onValueChange={(calls) => set({ calls })}
              min={1}
              integer
            />
          </Field>
          <Field label={t("Queries")} error={missing(held.statements)}>
            <NumberField
              value={held.statements}
              onValueChange={(statements) => set({ statements })}
              min={0}
              integer
            />
          </Field>
          <Field label={t("Rows")} error={missing(held.rows)}>
            <NumberField
              value={held.rows}
              onValueChange={(rows) => set({ rows })}
              min={0}
              integer
            />
          </Field>
          <Field label={t("Data returned (MB)")} error={missing(held.bytes)}>
            <NumberField
              value={held.bytes === null ? null : held.bytes / MB}
              onValueChange={(mb) => set({ bytes: mb === null ? null : Math.round(mb * MB) })}
              min={0}
            />
          </Field>
        </div>
      </FieldSet>
    );
  };

  return (
    <form className="agents-form" onSubmit={submit} noValidate>
      <Switch
        checked={draft.enabled}
        onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
      >
        {t("Agents may connect")}
      </Switch>
      <RadioGroup
        legend={t("What agents may read")}
        value={draft.results}
        onValueChange={(results) =>
          setDraft({ ...draft, results: results === "rows" ? "rows" : "metadata" })
        }
        options={[
          { value: "metadata", label: t("Names and structure") },
          { value: "rows", label: t("Rows too") },
        ]}
      />
      {draft.results === "rows" ? (
        <Field
          label={t("Rows per answer")}
          error={missing(draft.rowsPerCall) ?? server.rowsPerCall}
        >
          <NumberField
            value={draft.rowsPerCall}
            onValueChange={(rowsPerCall) => setDraft({ ...draft, rowsPerCall })}
            min={1}
            max={2000}
            integer
          />
        </Field>
      ) : null}
      <AdvancedOptions
        hasError={
          (tried && !complete(draft)) || longest !== undefined || Object.keys(server).length > 0
        }
      >
        {base.signingIn ? (
          <FieldSet legend={t("Apps that may connect")}>
            <Checkbox
              checked={draft.apps.documents}
              onCheckedChange={(documents) =>
                setDraft({ ...draft, apps: { ...draft.apps, documents } })
              }
            >
              {t("Known by a web address")}
            </Checkbox>
            <Checkbox
              checked={draft.apps.registration}
              onCheckedChange={(registration) =>
                setDraft({ ...draft, apps: { ...draft.apps, registration } })
              }
            >
              {t("That register themselves")}
            </Checkbox>
          </FieldSet>
        ) : null}
        {budget("tokenBudget", t("Each token, per day"))}
        {budget("personBudget", t("Each person, per day"))}
        <FieldSet legend={t("Requests a minute")}>
          <div className="agents-form__budget">
            <Field label={t("Each token")} error={missing(draft.requestsPerMinute.token)}>
              <NumberField
                value={draft.requestsPerMinute.token}
                onValueChange={(token) =>
                  setDraft({ ...draft, requestsPerMinute: { ...draft.requestsPerMinute, token } })
                }
                min={1}
                max={100_000}
                integer
              />
            </Field>
            <Field label={t("Each person")} error={missing(draft.requestsPerMinute.person)}>
              <NumberField
                value={draft.requestsPerMinute.person}
                onValueChange={(person) =>
                  setDraft({ ...draft, requestsPerMinute: { ...draft.requestsPerMinute, person } })
                }
                min={1}
                max={1_000_000}
                integer
              />
            </Field>
          </div>
        </FieldSet>
        <div className="agents-form__budget">
          <Field
            label={t("Tokens last (days)")}
            error={missing(draft.tokenDefaultDays) ?? longest ?? server.tokenDefaultDays}
          >
            <NumberField
              value={draft.tokenDefaultDays}
              onValueChange={(tokenDefaultDays) => setDraft({ ...draft, tokenDefaultDays })}
              min={1}
              max={365}
              integer
            />
          </Field>
          <Field label={t("At most (days)")} error={missing(draft.tokenMaxDays)}>
            <NumberField
              value={draft.tokenMaxDays}
              onValueChange={(tokenMaxDays) => setDraft({ ...draft, tokenMaxDays })}
              min={1}
              max={365}
              integer
            />
          </Field>
        </div>
      </AdvancedOptions>
      <DialogError error={error !== null && Object.keys(server).length === 0 ? error : null} />
      <div className="agents-form__actions">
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
          setDraft(theirs.settings);
        }}
        onKeepMine={() => {
          if (!theirs) return;
          setBase(theirs);
          setDraft(movedOnto(base.settings, draft, theirs.settings));
        }}
      />
      <LeaveDialog
        blocker={blocker}
        sent={saving}
        unsaved={dirty}
        lost={t("Your changes to the settings will be lost.")}
        onLeave={leave}
      />
    </form>
  );
}

/** Every token and connected app that is neither revoked nor expired, newest first, with whose it is. */
function EveryonesTokens() {
  const readAgain = useReadListsAgain();
  const list = useListParts(agentAdminRoutes.tokens, { query: {} }, (answer) => answer.tokens, {
    keep: true,
  });
  useUnread(list.unread);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  return (
    <section className="agents-tokens" aria-labelledby="agents-tokens-title">
      <h2 id="agents-tokens-title" className="agents-tokens__title">
        {t("Tokens and apps")}
      </h2>
      {list.isPending ? (
        <Loading label={t("Loading the tokens")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : list.firstError && list.items.length === 0 ? (
        <ErrorState
          size="compact"
          align="start"
          title={t("Novi could not load the tokens")}
          error={list.firstError}
          onRetry={list.refetch}
          headingLevel={3}
        />
      ) : list.items.length === 0 ? (
        <p className="agents-tokens__none">{t("No tokens or apps.")}</p>
      ) : (
        <ul className="agents-tokens__list">
          {list.items.map((token) => (
            <li key={token.id} className="agents-tokens__token">
              <div className="agents-tokens__text">
                <span className="agents-tokens__name">
                  {t("{name}, {owner}’s", { name: token.name, owner: token.owner?.name ?? "" })}
                </span>
                <span className="agents-tokens__facts">
                  {[
                    ...appOf(token),
                    ...abilitiesOf(token.scopes),
                    ...limitsOf(token),
                    lastUseOf(token),
                  ].join(" · ")}
                </span>
              </div>
              <Button size="compact" onClick={() => setRevoking(token)}>
                {token.app === null ? t("Revoke") : t("Disconnect")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <LoadMore boundary={list.boundary} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => (open ? null : setRevoking(null))}
        tone="danger"
        {...endingWords(revoking)}
        onConfirm={async () => {
          if (!revoking) return;
          await call(agentAdminRoutes.revoke, { params: { id: revoking.id } });
          await readAgain();
        }}
      />
    </section>
  );
}
