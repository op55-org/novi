import "./agents.css";
import {
  type AccessToken,
  type AgentBudget,
  type AgentRequestLimit,
  type AgentSettings,
  type AgentSettingsRead,
  agentAdminRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { apiKey, apiQuery, call, useListParts } from "../../../api/index.ts";
import { keepFieldChangesSince, sameValue } from "../../../app/drafts.ts";
import { ReadFailure } from "../../../app/ReadFailure.tsx";
import { SavedFormDialogs, useSavedForm } from "../../../app/savedForm.tsx";
import { t } from "../../../i18n/index.ts";
import {
  AdvancedOptions,
  Button,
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
  refusedFields,
  SkeletonText,
  Switch,
  useToast,
} from "../../../ui/index.ts";
import { abilitiesOf, lastUseOf, limitsOf } from "../../account/Tokens.tsx";
import { AdminScreen } from "../people/AdminScreen.tsx";

/**
 * Agents: whether they may connect, what their results may hold, their
 * budgets and tokens' lifetimes; and everyone's tokens, each revoked here.
 */
export function AgentsPage() {
  const settings = useQuery(apiQuery(agentAdminRoutes.settings));
  return (
    <AdminScreen area="agents" title={t("Agents")} crumbs={[t("Agents")]} width="narrow">
      <PageHeader title={t("Agents")} />
      {settings.isPending ? (
        <Loading label={t("Loading the settings")}>
          <SkeletonText lines={6} />
        </Loading>
      ) : settings.data === undefined ? (
        <ReadFailure
          reads={[settings]}
          title={t("Novi could not load the settings")}
          noAccess={<NoAccess what={t("agents")} />}
        />
      ) : (
        <>
          <AgentsForm saved={settings.data} />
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

/** The settings as a form (`useSavedForm`). */
function AgentsForm({ saved }: { saved: AgentSettingsRead }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const form = useSavedForm<AgentSettingsRead, HeldSettings>({
    read: saved,
    queryKey: apiQuery(agentAdminRoutes.settings).queryKey,
    fields: (read) => read.settings,
    changed: (base, draft) => !sameValue(draft, base.settings),
    rebase: (from, draft, next) => movedOnto(from.settings, draft, next.settings),
    // Only a draft with every number is saved (`submit`).
    send: (from, draft, signal) =>
      call(
        agentAdminRoutes.updateSettings,
        { body: { revision: from.revision, settings: draft as AgentSettings } },
        { signal },
      ),
    readAgain: (signal) => call(agentAdminRoutes.settings, undefined, { signal }),
    onSaved: () => {
      void queryClient.invalidateQueries({ queryKey: apiKey(agentAdminRoutes.tokens) });
      toast({ tone: "success", title: t("Saved") });
    },
  });
  const { draft, setDraft, dirty, error } = form;
  const [tried, setTried] = useState(false);

  const server = refusedFields(error, "body.settings");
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
    form.save();
  };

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
        <Button type="submit" variant="primary" loading={form.saving} disabled={!dirty}>
          {t("Save changes")}
        </Button>
      </div>
      <SavedFormDialogs
        form={form}
        conflict={t("Someone else changed the settings")}
        leaving={t("Your changes to the settings will be lost.")}
      />
    </form>
  );
}

/** Every token that is neither revoked nor expired, newest first, with whose it is. */
function EveryonesTokens() {
  const queryClient = useQueryClient();
  const list = useListParts(agentAdminRoutes.tokens, { query: {} }, (answer) => answer.tokens);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  return (
    <section className="agents-tokens" aria-labelledby="agents-tokens-title">
      <h2 id="agents-tokens-title" className="agents-tokens__title">
        {t("Tokens")}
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
        <p className="agents-tokens__none">{t("No tokens.")}</p>
      ) : (
        <ul className="agents-tokens__list">
          {list.items.map((token) => (
            <li key={token.id} className="agents-tokens__token">
              <div className="agents-tokens__text">
                <span className="agents-tokens__name">
                  {t("{name}, {owner}’s", { name: token.name, owner: token.owner?.name ?? "" })}
                </span>
                <span className="agents-tokens__facts">
                  {[...abilitiesOf(token.scopes), ...limitsOf(token), lastUseOf(token)].join(" · ")}
                </span>
              </div>
              <Button size="compact" onClick={() => setRevoking(token)}>
                {t("Revoke")}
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
        title={t("Revoke “{name}”?", { name: revoking?.name ?? "" })}
        description={t("Agents using it are refused from their next request.")}
        confirmLabel={t("Revoke")}
        onConfirm={async () => {
          if (!revoking) return;
          await call(agentAdminRoutes.revoke, { params: { id: revoking.id } });
          await queryClient.invalidateQueries({ queryKey: apiKey(agentAdminRoutes.tokens) });
        }}
      />
    </section>
  );
}
