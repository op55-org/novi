import "./choices.css";
import {
  type AccessToken,
  type AgentScope,
  authRoutes,
  datasourceRoutes,
  isNoviError,
  type Me,
  SIGN_IN_AGAIN,
  type TokenPolicy,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { LogIn } from "lucide-react";
import { useState } from "react";
import { apiQuery, authStatusQuery, call, useMe } from "../../api/index.ts";
import { lateLine, useSubmit } from "../../app/saving.tsx";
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
import { CredentialsForm, type TypedCredentials } from "../auth/CredentialsForm.tsx";
import { useRememberMe } from "../auth/session.ts";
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
  /** The data sources it is kept to, or null for every one. The field offers one at a time. */
  sources: AccessToken["dataSources"];
  oneCollection: boolean;
  collectionId: string | null;
  /** Several collections an app is kept to already, which no field offers; null once let go. */
  collections: AccessToken["collections"];
  days: number;
}

/** Nothing beyond reading, no limits, and the usual lifetime: what a person starts from. */
export const firstChoices = (policy: TokenPolicy): AgentChoices => ({
  scopes: new Set(),
  sources: null,
  oneCollection: false,
  collectionId: null,
  collections: null,
  days: policy.tokenDefaultDays,
});

/**
 * What a person starts from when an app they connected asks again: what it
 * has of what it asks for (`offered`), within the limits it has. Nothing it
 * does not have is chosen, and no limit is let go of unsaid.
 */
export function choicesKept(
  policy: TokenPolicy,
  connected: AccessToken,
  offered: readonly AgentScope[],
): AgentChoices {
  const scopes = new Set<AgentScope>();
  // What a scope needs comes before it in the list.
  for (const { scope, needs } of CHOSEN) {
    const has = connected.scopes.includes(scope) && offered.includes(scope);
    if (has && (needs === undefined || scopes.has(needs))) scopes.add(scope);
  }
  const { dataSources, collections } = connected;
  const [only, ...others] = collections ?? [];
  const one = only !== undefined && others.length === 0;
  return {
    ...firstChoices(policy),
    scopes,
    sources: dataSources,
    oneCollection: one,
    collectionId: one ? only.id : null,
    collections: one ? null : collections,
  };
}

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
    dataSourceIds: choices.sources?.map(({ id }) => id) ?? null,
    collectionIds:
      choices.oneCollection && choices.collectionId !== null
        ? [choices.collectionId]
        : (choices.collections?.map(({ id }) => id) ?? null),
    expiresInDays: choices.days,
  };
}

/** The lifetimes offered, in days, up to the longest the administrator allows. */
function lifetimes(policy: TokenPolicy): number[] {
  const days = [1, 7, 30, 90, 180, 365, policy.tokenDefaultDays, policy.tokenMaxDays];
  return [...new Set(days)].filter((day) => day <= policy.tokenMaxDays).sort((a, b) => a - b);
}

interface ChoiceFields {
  choices: AgentChoices;
  onChange: (choices: AgentChoices) => void;
}

/** Every field of the choices: `offered` are the scopes there are to choose. */
export function AgentChoicesFields({
  offered,
  ...fields
}: ChoiceFields & {
  policy: TokenPolicy;
  offered: readonly AgentScope[];
  tried: boolean;
}) {
  return (
    <>
      <ScopeFields
        legend={t("It may also")}
        choices={fields.choices}
        onChange={fields.onChange}
        offered={offered}
      />
      <LimitFields {...fields} />
    </>
  );
}

/**
 * Those of the scopes a person chooses among that are `offered`, or nothing
 * where none is. One that needs another waits for it, and goes with it.
 */
export function ScopeFields({
  legend,
  choices,
  onChange,
  offered,
}: ChoiceFields & { legend: string; offered: readonly AgentScope[] }) {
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
  if (shown.length === 0) return null;
  return (
    <FieldSet legend={legend}>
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
  );
}

/** What it is kept to, and for how long, behind Advanced options. */
export function LimitFields({
  choices,
  onChange,
  policy,
  tried,
}: ChoiceFields & {
  policy: TokenPolicy;
  /** Whether the person tried to send them: what is missing is said from then on. */
  tried: boolean;
}) {
  const sources = useQuery(apiQuery(datasourceRoutes.list));
  const collectionError = tried && !choicesMade(choices) ? t("Choose a collection.") : undefined;
  const listed = sources.data?.datasources ?? [];
  const kept = choices.sources;
  const keptValue = kept === null ? EVERY_SOURCE : kept.map(({ id }) => id).join(" ");
  const unseen = t("A data source you no longer see");
  const sourceOptions = [
    { value: EVERY_SOURCE, label: t("Every data source") },
    ...listed.map((source) => ({ value: source.id, label: source.name })),
    // Several, or one that is not in the list: the field says which, and is never blank.
    ...(kept !== null && !listed.some((source) => source.id === keptValue)
      ? [
          {
            value: keptValue,
            label: kept
              .map(
                ({ id, name }) =>
                  listed.find((source) => source.id === id)?.name ??
                  // Until the list is here, by the name it was chosen by.
                  (sources.data === undefined ? (name ?? unseen) : unseen),
              )
              .join(", "),
          },
        ]
      : []),
  ];
  const chooseSource = (value: string) => {
    const chosen = listed.find((source) => source.id === value);
    if (value === EVERY_SOURCE) onChange({ ...choices, sources: null });
    else if (chosen) onChange({ ...choices, sources: [{ id: chosen.id, name: chosen.name }] });
  };
  return (
    <AdvancedOptions hasError={collectionError !== undefined}>
      <Field label={t("Data sources")}>
        <Select value={keptValue} onValueChange={chooseSource} options={sourceOptions} />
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
      {choices.collections !== null ? (
        <Checkbox checked onCheckedChange={() => onChange({ ...choices, collections: null })}>
          {t("Only in {names}", {
            names: choices.collections
              .map(({ name }) => name ?? t("a collection you no longer see"))
              .join(", "),
          })}
        </Checkbox>
      ) : (
        <Checkbox
          checked={choices.oneCollection}
          onCheckedChange={(oneCollection) => onChange({ ...choices, oneCollection })}
        >
          {t("Only one collection, and those inside it")}
        </Checkbox>
      )}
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

/** Signing in again through the provider the person came by, whatever way that one signs people in. */
export interface SignInAgain {
  /** The provider they can sign in through again, or null when none signs them in now. */
  provider: Me["signIn"]["providers"][number] | null;
  /** The provider whose name and password are asked for (`SignInAgainForm`); null while none is. */
  asking: { name: string; prompt: string } | null;
  /** Whether they are on the way: to the provider's page, or with what this one sent. */
  busy: boolean;
  /** What to say once it takes long (`lateLine`). */
  late: string | null;
  error: unknown;
  go: () => void;
  send: (typed: TypedCredentials) => boolean;
  /** Ends what is on its way, and asks for no name. */
  end: () => void;
}

/**
 * Signs the person in again, one attempt at a time: by the provider's own
 * page, which the browser comes back from to `back`, a path of this site;
 * by a name and password asked for here; or in place, where the provider
 * says who this page's requests are from. The last two begin a new session
 * under the page and then call `done`.
 */
export function useSignInAgain(back: string, done: () => void): SignInAgain {
  const me = useMe();
  const submit = useSubmit();
  const start = useStartProvider(submit, back);
  const rememberMe = useRememberMe();
  const [asks, setAsks] = useState(false);
  const status = useQuery({ ...authStatusQuery(), enabled: asks });
  /** The one their session began through, while they can sign in through it again. */
  const provider =
    me.signIn.providers.find((each) => each.id === me.signIn.sessionProvider?.id) ??
    me.signIn.providers[0] ??
    null;
  const signedIn = (person: Me) => {
    setAsks(false);
    rememberMe(person);
    done();
  };
  return {
    provider,
    asking:
      asks && provider
        ? {
            name: provider.name,
            prompt:
              status.data?.methods.find((each) => each.id === provider.id)?.prompt?.name ??
              t("User name"),
          }
        : null,
    busy: start.leaving !== null || submit.busy,
    late: lateLine(submit),
    error: submit.error,
    go: () => {
      if (!provider) return;
      const params = { id: provider.id };
      if (provider.shape === "redirect") start.go(provider.id);
      else if (provider.shape === "credentials") setAsks(true);
      else {
        void submit.run(
          ({ signal }) =>
            call(authRoutes.continueThrough, { params, body: { asked: true } }, { signal }),
          { done: signedIn },
        );
      }
    },
    send: (typed) => {
      if (submit.busy || !provider) return false;
      const params = { id: provider.id };
      void submit.run(
        ({ signal }) => call(authRoutes.signInThrough, { params, body: typed }, { signal }),
        { done: signedIn },
      );
      return true;
    },
    end: () => {
      submit.end();
      setAsks(false);
    },
  };
}

/** The name and password a provider checks, in place of the form that asked for them. */
export function SignInAgainForm({ again }: { again: SignInAgain }) {
  const label = again.asking?.prompt ?? t("User name");
  return (
    <CredentialsForm
      name={{ label, missing: t("{label} is needed.", { label }) }}
      busy={again.busy}
      error={again.error}
      onSend={again.send}
      beside={
        <Button data-while-held="" variant="quiet" onClick={again.end}>
          {t("Back")}
        </Button>
      }
    />
  );
}

/** The proof's fields, with the way to sign in again where that is the proof (`useSignInAgain`). */
export function ProofFields({
  proof,
  error,
  tried,
  again,
}: {
  proof: Proof;
  error: unknown;
  tried: boolean;
  again: SignInAgain;
}) {
  const me = useMe();
  const { provider } = again;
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
          {provider?.shape ? (
            <Button icon={<LogIn />} loading={again.busy} onClick={again.go}>
              {t("Continue with {name}", { name: provider.name })}
            </Button>
          ) : null}
          <DialogError error={again.error} />
        </div>
      ) : null}
    </>
  );
}
