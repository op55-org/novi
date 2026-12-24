import "./choices.css";
import {
  type AgentScope,
  datasourceRoutes,
  isNoviError,
  SIGN_IN_AGAIN,
  type TokenPolicy,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { LogIn } from "lucide-react";
import { useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  AdvancedOptions,
  Button,
  Checkbox,
  DialogError,
  Field,
  FieldSet,
  ListFailure,
  Loading,
  PasswordField,
  Select,
  SkeletonText,
  serverFieldErrors,
} from "../../ui/index.ts";
import { useStartProvider } from "../auth/startProvider.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";

/**
 * What a person chooses when they let an agent in, whether they make it a
 * token or allow an app that asks: what it may do beyond reading, what it
 * is kept to, and for how long; and showing that it is them who chooses.
 * One form for both, so an app is offered what a token is.
 */

export interface AgentChoices {
  scopes: ReadonlySet<AgentScope>;
  /** One data source, or null for every one. */
  sourceId: string | null;
  oneCollection: boolean;
  collectionId: string | null;
  days: number;
}

/** Nothing beyond reading, no limits, and the usual lifetime: what a person starts from, always. */
export const firstChoices = (policy: TokenPolicy): AgentChoices => ({
  scopes: new Set(),
  sourceId: null,
  oneCollection: false,
  collectionId: null,
  days: policy.tokenDefaultDays,
});

/** Whether the choices can be sent: a collection is chosen where one is asked for. */
export const choicesMade = (choices: AgentChoices): boolean =>
  !choices.oneCollection || choices.collectionId !== null;

/** The scopes a person chooses among; reading is every agent's. */
const CHOSEN: { scope: AgentScope; label: () => string; needs?: AgentScope }[] = [
  { scope: "data:read", label: () => t("Run queries and see rows") },
  { scope: "data:sql", label: () => t("Write SQL"), needs: "data:read" },
  { scope: "drafts:write", label: () => t("Save drafts for me to open") },
  { scope: "content:publish", label: () => t("Publish its drafts"), needs: "drafts:write" },
];

/** What the field of data sources holds for every one of them. No id is this, and it is never sent. */
const EVERY_SOURCE = "every";

/** The choices as the server takes them. */
export function sentChoices(choices: AgentChoices) {
  return {
    scopes: CHOSEN.map((each) => each.scope).filter((scope) => choices.scopes.has(scope)),
    dataSourceIds: choices.sourceId === null ? null : [choices.sourceId],
    collectionIds:
      choices.oneCollection && choices.collectionId !== null ? [choices.collectionId] : null,
    expiresInDays: choices.days,
  };
}

/** The lifetimes offered, in days, up to the longest the administrator allows. */
function lifetimes(policy: TokenPolicy): number[] {
  const days = [1, 7, 30, 90, 180, 365, policy.tokenDefaultDays, policy.tokenMaxDays];
  return [...new Set(days)].filter((day) => day <= policy.tokenMaxDays).sort((a, b) => a - b);
}

/**
 * The fields of the choices. `offered` are the scopes there are to choose;
 * one that needs another waits for it, and goes with it.
 */
export function AgentChoicesFields({
  choices,
  onChange,
  policy,
  offered,
  tried,
}: {
  choices: AgentChoices;
  onChange: (choices: AgentChoices) => void;
  policy: TokenPolicy;
  offered: readonly AgentScope[];
  /** Whether the person tried to send them: what is missing is said from then on. */
  tried: boolean;
}) {
  const sources = useQuery(apiQuery(datasourceRoutes.list));
  const toggle = (scope: AgentScope, on: boolean) => {
    const scopes = new Set(choices.scopes);
    if (on) {
      scopes.add(scope);
    } else {
      scopes.delete(scope);
      // What builds on it goes with it.
      for (const each of CHOSEN) if (each.needs === scope) scopes.delete(each.scope);
    }
    onChange({ ...choices, scopes });
  };
  const shown = CHOSEN.filter((each) => offered.includes(each.scope));
  const collectionError = tried && !choicesMade(choices) ? t("Choose a collection.") : undefined;
  const listed = sources.data?.datasources ?? [];
  const { sourceId } = choices;
  const sourceOptions = [
    { value: EVERY_SOURCE, label: t("Every data source") },
    ...listed.map((source) => ({ value: source.id, label: source.name })),
    // Chosen, and gone from the list since: the field says so, and is never blank.
    ...(sourceId !== null && !listed.some((source) => source.id === sourceId)
      ? [{ value: sourceId, label: t("A data source you no longer see") }]
      : []),
  ];
  return (
    <>
      {shown.length > 0 ? (
        <FieldSet legend={t("It may also")}>
          {shown.map((each) => (
            <Checkbox
              key={each.scope}
              checked={choices.scopes.has(each.scope)}
              disabled={each.needs !== undefined && !choices.scopes.has(each.needs)}
              onCheckedChange={(on) => toggle(each.scope, on)}
            >
              {each.label()}
            </Checkbox>
          ))}
        </FieldSet>
      ) : null}
      <AdvancedOptions hasError={collectionError !== undefined}>
        <Field label={t("Data sources")}>
          <Select
            value={sourceId ?? EVERY_SOURCE}
            onValueChange={(value) =>
              onChange({ ...choices, sourceId: value === EVERY_SOURCE ? null : value })
            }
            options={sourceOptions}
          />
        </Field>
        {sources.isPending ? (
          <Loading label={t("Loading the data sources")}>
            <SkeletonText lines={1} />
          </Loading>
        ) : sources.isLoadingError ? (
          <ListFailure onRetry={() => void sources.refetch()} retrying={sources.isRefetching}>
            {t("Data sources could not be loaded.")}
          </ListFailure>
        ) : null}
        <Checkbox
          checked={choices.oneCollection}
          onCheckedChange={(oneCollection) => onChange({ ...choices, oneCollection })}
        >
          {t("Only one collection, and what it holds")}
        </Checkbox>
        {choices.oneCollection ? (
          <Field label={t("Collection")} error={collectionError}>
            <CollectionPicker
              value={choices.collectionId}
              onValueChange={(collectionId) => onChange({ ...choices, collectionId })}
              choosable={() => true}
            />
          </Field>
        ) : null}
        <Field label={t("Expires after")}>
          <Select
            value={String(choices.days)}
            onValueChange={(value) => onChange({ ...choices, days: Number(value) })}
            options={lifetimes(policy).map((day) => ({
              value: String(day),
              label: t("{count} days", { count: day }),
            }))}
          />
        </Field>
      </AdvancedOptions>
    </>
  );
}

/** One text value of a refusal's details, by name. */
function detail(details: unknown, name: string): string | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const value: unknown = (details as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

/** Showing it is the person: their password, or a recent sign-in through their provider. */
export interface Proof {
  password: string;
  setPassword: (password: string) => void;
  /** Whether a password is needed and not given yet. */
  missing: boolean;
  /** What to send of it. */
  sent: { password?: string };
  /** Whether the last refusal is about this, and shown here. */
  refused: boolean;
}

/**
 * What an agent is let in with outlasts the session it is asked in, so the
 * person shows it is them: their password, when they may sign in with one;
 * otherwise the server asks for a recent sign-in, and the fields offer to
 * sign in again through their provider. `error` is the last answer's.
 */
export function useProof(error: unknown): Proof {
  const me = useMe();
  const [password, setPassword] = useState("");
  const needsPassword = me.signIn.password;
  const { wrongPassword, signInAgain } = refusalOf(error);
  return {
    password,
    setPassword,
    missing: needsPassword && password === "",
    sent: needsPassword ? { password } : {},
    refused: wrongPassword !== null || signInAgain !== null,
  };
}

/** What a refusal says of who asked: the words of a wrong password, or of a sign-in too long ago. */
function refusalOf(error: unknown): { wrongPassword: string | null; signInAgain: string | null } {
  const refusal = isNoviError(error) ? error : null;
  const forbidden = refusal?.code === "forbidden" ? refusal : null;
  return {
    wrongPassword:
      forbidden && detail(forbidden.details, "field") === "password"
        ? forbidden.message
        : refusal?.code === "invalid-request"
          ? (serverFieldErrors(refusal.details, "body").password ?? null)
          : null,
    signInAgain:
      forbidden && detail(forbidden.details, "reason") === SIGN_IN_AGAIN ? forbidden.message : null,
  };
}

/** The proof's fields; `back` is the path of this site a new sign-in comes back to. */
export function ProofFields({
  proof,
  error,
  tried,
  back,
}: {
  proof: Proof;
  error: unknown;
  tried: boolean;
  back: string;
}) {
  const me = useMe();
  const start = useStartProvider(back);
  const provider = me.signIn.sessionProvider ?? me.signIn.providers[0] ?? null;
  const { wrongPassword, signInAgain } = refusalOf(error);
  return (
    <>
      {me.signIn.password ? (
        <>
          <input type="email" autoComplete="username" value={me.user.email} readOnly hidden />
          <Field
            label={t("Your password")}
            error={
              tried && proof.missing ? t("Enter your password.") : (wrongPassword ?? undefined)
            }
          >
            <PasswordField
              autoComplete="current-password"
              value={proof.password}
              onChange={(event) => proof.setPassword(event.target.value)}
            />
          </Field>
        </>
      ) : null}
      {signInAgain !== null ? (
        <div className="agent-proof" role="alert">
          <p>{signInAgain}</p>
          {provider ? (
            <Button
              icon={<LogIn />}
              loading={start.going === provider.id}
              onClick={() => start.go(provider.id)}
            >
              {t("Continue with {name}", { name: provider.name })}
            </Button>
          ) : null}
          <DialogError error={start.error} />
        </div>
      ) : null}
    </>
  );
}
