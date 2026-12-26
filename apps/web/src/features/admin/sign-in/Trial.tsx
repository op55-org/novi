import {
  EVERYONE_GROUP_ID,
  type GroupSummary,
  type Json,
  MAX_TYPED_NAME,
  MAX_TYPED_PASSWORD,
  type SignInFailure,
  type SignInProvider,
  type SignInProviderKind,
  signInProviderRoutes,
  type TrialAnswer,
  type TrialDecision,
} from "@novi/core";
import { useLocation, useRouter } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { call } from "../../../api/index.ts";
import { isAbort, useSubmit } from "../../../app/saving.tsx";
import { locale, t } from "../../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogFooter,
  Field,
  Notice,
  PasswordField,
  Select,
  Table,
  type TableColumn,
  TextField,
} from "../../../ui/index.ts";
import { goAway } from "../../auth/away.ts";
import { failureWords } from "../../auth/failures.ts";
import type { TrialTools } from "./ProviderForm.tsx";

/**
 * Trying a saved provider, as its shape has people sign in: the browser
 * goes to the provider and back; or a name and password are typed here; or
 * this request itself says who it is from. The page then shows who the
 * provider said signed in, every claim it gave, and what Novi would do
 * with them. Nothing is changed and no session starts. What comes back is
 * shown once, to the administrator who tried, and kept nowhere but this
 * page: the answer of a provider the browser went to arrives in the
 * address's fragment, which is taken out of the address before it is sent
 * to be completed. From the claims shown, a claim can be mapped to a group
 * or an attribute, as a change to save.
 *
 * A trial is of the settings this page shows: it carries their revision,
 * which the server refuses once they are not the saved ones. When the page
 * reads newer ones, what an older trial found goes, with one still on its
 * way and a password typed for it. A password is this form's until it is
 * sent, and is typed again to be tried again.
 */
export function Trial({
  provider,
  kind,
  tools,
  failed,
  groups,
}: {
  provider: SignInProvider;
  kind: SignInProviderKind;
  tools: TrialTools;
  /** Why the trial the address names did not get as far as the provider's answer. */
  failed: SignInFailure | undefined;
  groups: readonly GroupSummary[];
}) {
  const router = useRouter();
  const location = useLocation();
  const start = useSubmit();
  const here = useSubmit();
  const [typed, setTyped] = useState({ name: "", password: "" });
  const [tried, setTried] = useState(false);
  const [going, setGoing] = useState(false);
  const { revision } = provider;
  /** What the last trial found, and the revision it was of. */
  const [found, setFound] = useState<{ revision: number; answer: TrialAnswer } | null>(null);
  const answer = found?.revision === revision ? found.answer : null;
  /** The revision the page came with, whose trial the address speaks of. */
  const [cameWith] = useState(revision);
  const [completing, setCompleting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const handled = useRef<string | null>(null);

  // Whether the page is drawn, so an answer that comes after it went is disowned.
  const drawn = useRef(true);
  useEffect(() => {
    drawn.current = true;
    return () => {
      drawn.current = false;
    };
  }, []);

  // The provider's answer, once: out of the address first, so neither a reload nor the history
  // sends it again, then to the server, which completes it for the administrator who began it.
  // The request is not stopped when the page goes, since a trial completes once and stopping it
  // would only lose its answer (a page drawn twice in development would): it is disowned.
  const fragment = new URLSearchParams(location.hash.replace(/^#/, "")).get("trial");
  useEffect(() => {
    if (fragment === null || handled.current === fragment) return;
    handled.current = fragment;
    router.history.replace(`${location.pathname}${location.searchStr}`, undefined, {
      ignoreBlocker: true,
    });
    setCompleting(true);
    setError(null);
    call(signInProviderRoutes.completeTrial, {
      params: { id: provider.id },
      body: { response: fragment },
    }).then(
      (result) => {
        if (!drawn.current) return;
        setFound({ revision, answer: result });
        setCompleting(false);
      },
      (caught: unknown) => {
        if (!drawn.current || isAbort(caught)) return;
        setError(caught);
        setCompleting(false);
      },
    );
  }, [fragment]);

  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setGoing(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  // Other settings than those tried: what was under way is not of them, and the password was not
  // typed for where they send it.
  const endStart = start.end;
  const endHere = here.end;
  const shown = useRef(revision);
  useEffect(() => {
    if (shown.current === revision) return;
    shown.current = revision;
    endStart();
    endHere();
    setError(null);
    setTried(false);
    setTyped((now) => ({ ...now, password: "" }));
  }, [revision, endStart, endHere]);

  const { prompt } = kind;
  /** Takes what is typed; an answer to another name or password goes. */
  const retype = (change: Partial<typeof typed>) => {
    here.end();
    setFound(null);
    setTyped((now) => ({ ...now, ...change }));
  };
  /** Tries one that sends the browser nowhere: what it finds is the answer. */
  const tryHere = () => {
    setTried(true);
    if (here.busy || (prompt && (typed.name.trim() === "" || typed.password === ""))) return;
    setFound(null);
    const body = prompt ? { revision, ...typed } : { revision };
    void here.run(
      (attempt) =>
        call(
          signInProviderRoutes.tryHere,
          { params: { id: provider.id }, body },
          { signal: attempt.signal },
        ),
      { done: (result) => setFound({ revision, answer: result }) },
    );
    setTyped((now) => ({ ...now, password: "" }));
    setTried(false);
  };

  /** Tries one that sends the browser to the provider, which comes back with the answer. */
  const goThere = () => {
    if (going || start.busy) return;
    void start.run(
      (attempt) =>
        call(
          signInProviderRoutes.startTrial,
          { params: { id: provider.id }, body: { revision } },
          { signal: attempt.signal },
        ),
      {
        done: ({ redirectUrl }) => {
          if (goAway(redirectUrl)) setGoing(true);
        },
      },
    );
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (cannot) return;
    if (kind.shape === "redirect") goThere();
    else tryHere();
  };

  const cannot = tools.dirty || !provider.typeAvailable || completing;
  const startError = start.error ?? here.error;
  return (
    <section className="signin-trial" aria-label={t("Try it")}>
      <form className="signin-trial__form" onSubmit={submit} noValidate>
        {prompt ? (
          <div className="signin-trial__typed">
            <Field
              label={prompt.name}
              error={
                tried && typed.name.trim() === ""
                  ? t("{label} is needed.", { label: prompt.name })
                  : undefined
              }
            >
              <TextField
                value={typed.name}
                onChange={(event) => retype({ name: event.target.value })}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={MAX_TYPED_NAME}
              />
            </Field>
            <Field
              label={t("Password")}
              error={tried && typed.password === "" ? t("Enter a password.") : undefined}
            >
              <PasswordField
                value={typed.password}
                onChange={(event) => retype({ password: event.target.value })}
                autoComplete="off"
                maxLength={MAX_TYPED_PASSWORD}
              />
            </Field>
          </div>
        ) : null}
        <div className="signin-trial__start">
          <Button type="submit" loading={going || start.busy || here.busy} disabled={cannot}>
            {t("Try it")}
          </Button>
          {tools.dirty ? (
            <span className="signin-trial__why">{t("Save your changes to try them.")}</span>
          ) : null}
        </div>
      </form>
      {startError ? (
        <Notice tone="danger" role="alert" title={t("Novi could not start a trial")}>
          {startError instanceof Error ? startError.message : t("Try again.")}
        </Notice>
      ) : null}
      {completing ? (
        <div className="signin-checking" role="status">
          {t("Reading what {provider} sent…", { provider: provider.name })}
        </div>
      ) : null}
      {error ? (
        <Notice tone="danger" role="alert" title={t("Novi could not complete the trial")}>
          {error instanceof Error ? error.message : t("Try again.")}
        </Notice>
      ) : null}
      {failed !== undefined &&
      revision === cameWith &&
      answer === null &&
      !completing &&
      fragment === null ? (
        <Notice tone="danger" role="alert" title={t("The trial did not sign anyone in")}>
          {failureWords(failed, provider.name)}
        </Notice>
      ) : null}
      {answer ? (
        <TrialResult answer={answer} provider={provider} tools={tools} groups={groups} />
      ) : null}
    </section>
  );
}

function TrialResult({
  answer,
  provider,
  tools,
  groups,
}: {
  answer: TrialAnswer;
  provider: SignInProvider;
  tools: TrialTools;
  groups: readonly GroupSummary[];
}) {
  const [mapping, setMapping] = useState<{ kind: "group" | "attribute"; claim: Claim } | null>(
    null,
  );
  if (answer.status === "failed") {
    return (
      <Notice tone="danger" role="alert" title={t("The trial did not sign anyone in")}>
        {answer.said ?? failureWords(answer.failure, provider.name)}
        {answer.problem ? ` ${answer.problem.words}` : null}
      </Notice>
    );
  }
  const { identity, claims, warnings, decision } = answer;
  const columns: TableColumn<Claim>[] = [
    { key: "name", header: t("Claim"), rowHeader: true, cell: (claim) => claim.name },
    { key: "value", header: t("Value"), cell: (claim) => <ClaimValue value={claim.value} /> },
  ];
  return (
    <div className="signin-trial__result">
      {warnings.map((warning) => (
        <Notice key={warning.name}>{warning.words}</Notice>
      ))}
      <dl className="signin-facts">
        <dt>{t("Subject")}</dt>
        <dd>{identity.subject}</dd>
        <dt>{t("Email")}</dt>
        <dd>
          {identity.email === null
            ? t("None given")
            : identity.emailVerified === true
              ? t("{email}, verified", { email: identity.email })
              : identity.emailVerified === false
                ? t("{email}, not verified", { email: identity.email })
                : t("{email}, verification not said", { email: identity.email })}
        </dd>
        {identity.name !== null ? (
          <>
            <dt>{t("Name")}</dt>
            <dd>{identity.name}</dd>
          </>
        ) : null}
        <dt>{t("Novi would")}</dt>
        <dd>
          <DecisionWords decision={decision} providerName={provider.name} />
        </dd>
      </dl>
      <Table
        caption={t("Claims from {provider}", { provider: provider.name })}
        columns={columns}
        rows={claims}
        rowKey={(claim) => claim.name}
        rowLabel={(claim) => claim.name}
        rowActions={(claim) =>
          mappable(claim.value)
            ? [
                {
                  label: t("Put people in a group by it"),
                  onSelect: () => setMapping({ kind: "group", claim }),
                },
                {
                  label: t("Give it to people as an attribute"),
                  onSelect: () => setMapping({ kind: "attribute", claim }),
                },
              ]
            : []
        }
      />
      <MapDialog mapping={mapping} groups={groups} tools={tools} onClose={() => setMapping(null)} />
    </div>
  );
}

type Claim = { name: string; value: Json };

/** A claim's value as text: each value of a list apart, anything else as JSON. */
function ClaimValue({ value }: { value: Json }) {
  if (Array.isArray(value) && value.every((one) => typeof one !== "object" || one === null)) {
    return (
      <span className="signin-values">
        {value.map((one, index) => (
          <span key={index} className="signin-values__one">
            {String(one)}
          </span>
        ))}
      </span>
    );
  }
  return (
    <span className="signin-value">
      {typeof value === "string" ? value : JSON.stringify(value)}
    </span>
  );
}

/** The values a claim offers to map: its own, or each of its list's. */
function valuesOf(value: Json): string[] {
  const all = Array.isArray(value) ? value : [value];
  return all
    .filter((one): one is string | number | boolean => typeof one !== "object" && one !== null)
    .map(String);
}

/** Whether a claim's value can give a group or an attribute. */
function mappable(value: Json): boolean {
  return valuesOf(value).length > 0;
}

/** What Novi would do, in a sentence or two. */
function DecisionWords({
  decision,
  providerName,
}: {
  decision: TrialDecision;
  providerName: string;
}) {
  if (!decision.admitted) {
    return (
      <>
        {failureWords(decision.failure, providerName)}
        {decision.user
          ? ` ${t("({name}, {email})", { name: decision.user.name, email: decision.user.email })}`
          : null}
      </>
    );
  }
  const list = (items: string[]) =>
    new Intl.ListFormat(locale(), { type: "conjunction" }).format(items);
  const { account } = decision;
  const lines = [
    account.kind === "existing"
      ? t("Sign them in to {name}'s account ({email}).", account.user)
      : account.kind === "joined"
        ? t("Join {name}'s account ({email}) by its address, and sign them in.", account.user)
        : account.emailVerified
          ? t("Make a new account for {name} ({email}), and sign them in.", {
              name: account.name,
              email: account.email,
            })
          : t(
              "Make a new account for {name} with {email} as an address no one verified, and sign them in.",
              { name: account.name, email: account.email },
            ),
    decision.groups.length > 0
      ? t("Put them in {groups}.", { groups: list(decision.groups.map((group) => group.name)) })
      : null,
    Object.keys(decision.attributes).length > 0
      ? t("Give them {attributes}.", {
          attributes: list(
            Object.entries(decision.attributes).map(([name, value]) =>
              t("{name} {value}", {
                name,
                value: Array.isArray(value) ? value.map(String).join(" · ") : String(value),
              }),
            ),
          ),
        })
      : null,
    decision.removedAttributes.length > 0
      ? t("Remove {attributes}, which the claims do not give.", {
          attributes: list(decision.removedAttributes),
        })
      : null,
    decision.keptAdministrator
      ? t("Keep them in Administrators, as the last administrator.")
      : null,
  ].filter((line): line is string => line !== null);
  return <>{lines.join(" ")}</>;
}

/** Maps a claim shown by a trial to a group or an attribute: a change to the form, to save. */
function MapDialog({
  mapping,
  groups,
  tools,
  onClose,
}: {
  mapping: { kind: "group" | "attribute"; claim: Claim } | null;
  groups: readonly GroupSummary[];
  tools: TrialTools;
  onClose: () => void;
}) {
  const values = mapping ? valuesOf(mapping.claim.value) : [];
  const [value, setValue] = useState<string | null>(null);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [attribute, setAttribute] = useState("");
  const [tried, setTried] = useState(false);
  useEffect(() => {
    if (!mapping) return;
    setValue(values.length === 1 ? (values[0] ?? null) : null);
    setGroupId(null);
    setAttribute(mapping.claim.name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 128));
    setTried(false);
  }, [mapping]);
  const options = groups
    .filter((group) => group.id !== EVERYONE_GROUP_ID)
    .map((group) => ({ value: group.id, label: group.name }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (!mapping) return;
    if (mapping.kind === "group") {
      if (value === null || groupId === null) return;
      tools.addGroupMapping(mapping.claim.name, value, groupId);
    } else {
      if (attribute.trim() === "") return;
      tools.addAttributeMapping(mapping.claim.name, attribute.trim());
    }
    onClose();
  };
  return (
    <Dialog
      open={mapping !== null}
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={
        mapping?.kind === "group"
          ? t("Put people in a group by {claim}", { claim: mapping.claim.name })
          : t("Give people {claim} as an attribute", { claim: mapping?.claim.name ?? "" })
      }
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        {mapping?.kind === "group" ? (
          <>
            <Field
              label={t("When it holds")}
              error={tried && value === null ? t("Choose a value.") : undefined}
            >
              <Select
                value={value}
                onValueChange={setValue}
                options={values.map((one) => ({ value: one, label: one }))}
                placeholder={t("Value")}
              />
            </Field>
            <Field
              label={t("Group")}
              error={tried && groupId === null ? t("Choose a group.") : undefined}
            >
              <Select
                value={groupId}
                onValueChange={setGroupId}
                options={options}
                placeholder={t("Group")}
              />
            </Field>
          </>
        ) : (
          <Field
            label={t("Attribute")}
            error={tried && attribute.trim() === "" ? t("Name the attribute.") : undefined}
          >
            <TextField
              value={attribute}
              onChange={(event) => setAttribute(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              maxLength={128}
            />
          </Field>
        )}
        <DialogFooter>
          <Button onClick={onClose}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary">
            {t("Add")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
