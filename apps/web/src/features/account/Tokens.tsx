import {
  type AccessToken,
  type AgentScope,
  authRoutes,
  datasourceRoutes,
  isNoviError,
  type Me,
  type ProviderShape,
  SIGN_IN_AGAIN,
  type TokenPolicy,
  tokenRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Copy, KeyRound, LogIn } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, apiQuery, authStatusQuery, call, keptRead, useMe } from "../../api/index.ts";
import { lateLine, useSayFailed, useSubmit } from "../../app/saving.tsx";
import { useUnread } from "../../app/shell/Page.tsx";
import { formatDate, formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  AdvancedOptions,
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogError,
  DialogFooter,
  ErrorState,
  Field,
  FieldSet,
  Loading,
  PasswordField,
  Select,
  SkeletonText,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../ui/index.ts";
import { CredentialsForm } from "../auth/CredentialsForm.tsx";
import { useRememberMe } from "../auth/session.ts";
import { useStartProvider } from "../auth/startProvider.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";

/**
 * Where a person sent to sign in again before making a token comes back
 * to: the account page, which opens the New token dialog.
 */
const BACK_TO_NEW_TOKEN = "/account?token=new";

/** Whether a token still lets an agent in: neither revoked nor expired. */
function isLive(token: AccessToken): boolean {
  return token.revokedAt === null && new Date(token.expiresAt).getTime() > Date.now();
}

/** How many of the person's tokens still let an agent in; null until that is known. */
export function useLiveTokens(): number | null {
  const list = useQuery(apiQuery(tokenRoutes.list));
  return list.data ? list.data.tokens.filter(isLive).length : null;
}

/**
 * The choice, checked at first, to revoke the person's tokens with what
 * they are doing (signing out everywhere, changing their password), saying
 * how many there are once that is known. Not offered when they have none.
 */
export function RevokeTokensChoice({
  count,
  checked,
  onCheckedChange,
}: {
  count: number | null;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  if (count === 0) return null;
  return (
    <Checkbox checked={checked} onCheckedChange={onCheckedChange}>
      {count === null
        ? t("Revoke your tokens for agents too")
        : t("Revoke your {count} tokens for agents too", { count })}
    </Checkbox>
  );
}

/**
 * The person's personal access tokens, which agents connect with: each
 * with what it may do and when it was last used, revoked here; and a new
 * one, made in a dialog that shows it once. Shown while agents may
 * connect, or while the person has tokens.
 */
export function Tokens() {
  const list = useQuery(apiQuery(tokenRoutes.list));
  // A token just made is shown once, in a dialog of this section: it stays through a failed read.
  const kept = keptRead(list);
  useUnread(kept.unread);
  const [making, setMaking] = useState(false);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: apiKey(tokenRoutes.list) });
  // Back from signing in again to make a token: the dialog opens, and the address forgets it.
  const search: { token?: "new" | undefined } = useSearch({ strict: false });
  const navigate = useNavigate();
  const enabled = list.data?.policy.enabled ?? false;
  useEffect(() => {
    if (search.token !== "new" || !list.data) return;
    if (enabled) setMaking(true);
    void navigate({ to: "/account", search: {}, replace: true });
  }, [search.token, list.data, enabled]);

  if (kept.state === "pending") {
    return (
      <section className="account__group" aria-label={t("Tokens")}>
        <Loading label={t("Loading your tokens")}>
          <SkeletonText lines={2} />
        </Loading>
      </section>
    );
  }
  if (kept.state === "lost") {
    return (
      <section className="account__group" aria-label={t("Tokens")}>
        <ErrorState
          size="compact"
          align="start"
          title={t("Novi could not load your tokens")}
          error={kept.error}
          onRetry={kept.retry}
          retrying={kept.retrying}
          headingLevel={2}
        />
      </section>
    );
  }
  const { policy, tokens } = kept.data;
  if (!policy.enabled && tokens.length === 0) return null;
  return (
    <section className="account__group" aria-label={t("Tokens")}>
      {tokens.length > 0 ? (
        <ul className="account__tokens" aria-label={t("Tokens")}>
          {tokens.map((token) => (
            <TokenRow key={token.id} token={token} onRevoke={() => setRevoking(token)} />
          ))}
        </ul>
      ) : null}
      {policy.enabled ? (
        <div className="account__form-actions">
          <Button icon={<KeyRound />} onClick={() => setMaking(true)}>
            {t("New token")}
          </Button>
        </div>
      ) : null}
      <NewTokenDialog
        open={making}
        onOpenChange={setMaking}
        policy={policy}
        onMade={() => void refresh()}
      />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => (open ? null : setRevoking(null))}
        tone="danger"
        title={t("Revoke “{name}”?", { name: revoking?.name ?? "" })}
        description={t("Agents using it are refused from their next request.")}
        confirmLabel={t("Revoke")}
        onConfirm={async () => {
          if (!revoking) return;
          await call(tokenRoutes.revoke, { params: { id: revoking.id } });
          await refresh();
        }}
      />
    </section>
  );
}

/** What a token's scopes let an agent do beyond reading, in a few words. */
export function abilitiesOf(scopes: readonly AgentScope[]): string[] {
  const words: Record<AgentScope, string | null> = {
    "content:read": null,
    "data:read": t("Runs queries"),
    "data:sql": t("Writes SQL"),
    "drafts:write": t("Saves drafts"),
    "content:publish": t("Publishes"),
  };
  const abilities = scopes.flatMap((scope) => {
    const said = words[scope];
    return said === null ? [] : [said];
  });
  return abilities.length > 0 ? abilities : [t("Reads")];
}

/**
 * What a token is limited to, by the names the person may still see. A
 * limit to a collection reaches every collection inside it.
 */
export function limitsOf(token: AccessToken): string[] {
  const named = (limits: AccessToken["dataSources"]) =>
    (limits ?? []).map((limit) => limit.name ?? t("a data source you no longer see"));
  const collections = (token.collections ?? []).map(
    (limit) => limit.name ?? t("a collection you no longer see"),
  );
  return [
    ...(token.dataSources === null
      ? []
      : [t("Only {names}", { names: named(token.dataSources).join(", ") })]),
    ...(token.collections === null
      ? []
      : [t("Only in {names}, and collections inside", { names: collections.join(", ") })]),
  ];
}

/** When a token was last used, and by which client as it names itself. */
export function lastUseOf(token: AccessToken): string {
  if (token.lastUsedAt === null) return t("Not used yet");
  return token.lastClient
    ? t("Used {when} by {client}", {
        when: formatRelative(token.lastUsedAt),
        client: token.lastClient,
      })
    : t("Used {when}", { when: formatRelative(token.lastUsedAt) });
}

function TokenRow({ token, onRevoke }: { token: AccessToken; onRevoke: () => void }) {
  const live = isLive(token);
  const facts = [
    ...abilitiesOf(token.scopes),
    ...limitsOf(token),
    t("Made {date}", { date: formatDate(token.createdAt) }),
    lastUseOf(token),
    ...(live ? [t("Expires {date}", { date: formatDate(token.expiresAt) })] : []),
  ];
  return (
    <li className="account__token" data-live={live || undefined}>
      <div className="account__token-text">
        <span className="account__token-name">{token.name}</span>
        <span className="account__token-facts">{facts.join(" · ")}</span>
      </div>
      {live ? (
        <Button size="compact" onClick={onRevoke}>
          {t("Revoke")}
        </Button>
      ) : (
        <Badge>{token.revokedAt !== null ? t("Revoked") : t("Expired")}</Badge>
      )}
    </li>
  );
}

/** One text value of a refusal's details, by name. */
function detail(details: unknown, name: string): string | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const value: unknown = (details as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

/** The lifetimes offered, in days, up to the longest the administrator allows. */
function lifetimes(policy: TokenPolicy): number[] {
  const days = [1, 7, 30, 90, 180, 365, policy.tokenDefaultDays, policy.tokenMaxDays];
  return [...new Set(days)].filter((day) => day <= policy.tokenMaxDays).sort((a, b) => a - b);
}

/** The choice of no one data source. Not empty, which a select shows as nothing chosen. */
const EVERY_SOURCE = "every";

/** The scopes a person chooses among; reading is every token's. */
const CHOSEN: { scope: AgentScope; label: () => string; needs?: AgentScope; rows?: true }[] = [
  { scope: "data:read", label: () => t("Run queries and see rows"), rows: true },
  { scope: "data:sql", label: () => t("Write SQL"), needs: "data:read", rows: true },
  { scope: "drafts:write", label: () => t("Save drafts for me to open") },
  { scope: "content:publish", label: () => t("Publish its drafts"), needs: "drafts:write" },
];

/**
 * Makes a token: a name, what it may do, and, behind Advanced options,
 * what it is limited to and how long it lives. A token outlasts the
 * session it is made in, so the person shows it is them: their password,
 * when they may sign in with one; otherwise the server asks for a recent
 * sign-in, and the dialog offers to sign in again through their provider:
 * one they are sent to brings them back to it, and any other leaves what
 * is typed here as it is. Once made, it is shown once, with Copy and
 * the address agents connect to. While it is being made the dialog holds,
 * so the token is not lost to a closed dialog.
 */
function NewTokenDialog({
  open,
  onOpenChange,
  policy,
  onMade,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy: TokenPolicy;
  onMade: () => void;
}) {
  const toast = useToast();
  const me = useMe();
  const sayFailed = useSayFailed();
  const make = useSubmit();
  /** Signing in again, whatever the provider's way: one at a time, ended with the dialog. */
  const again = useSubmit();
  const start = useStartProvider(again, BACK_TO_NEW_TOKEN);
  const rememberMe = useRememberMe();
  /** Whether the dialog asks for the name and password their provider checks. */
  const [asking, setAsking] = useState(false);
  const needsPassword = me.signIn.password;
  /** The one their session began through, while they can sign in through it again. */
  const provider =
    me.signIn.providers.find((each) => each.id === me.signIn.sessionProvider?.id) ??
    me.signIn.providers[0] ??
    null;
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [scopes, setScopes] = useState<ReadonlySet<AgentScope>>(new Set());
  const [sourceId, setSourceId] = useState<string>(EVERY_SOURCE);
  const [oneCollection, setOneCollection] = useState(false);
  const [collectionId, setCollectionId] = useState<string | null>(null);
  const [days, setDays] = useState(policy.tokenDefaultDays);
  const [tried, setTried] = useState(false);
  const [made, setMade] = useState<{ secret: string; name: string } | null>(null);
  const sources = useQuery({ ...apiQuery(datasourceRoutes.list), enabled: open && made === null });
  const status = useQuery({ ...authStatusQuery(), enabled: open && asking });

  useEffect(() => {
    if (!open) return;
    setName("");
    setPassword("");
    setScopes(new Set());
    setSourceId(EVERY_SOURCE);
    setOneCollection(false);
    setCollectionId(null);
    setDays(policy.tokenDefaultDays);
    setTried(false);
    setMade(null);
    setAsking(false);
  }, [open]);

  const close = () => {
    make.end();
    again.end();
    setMade(null);
    onOpenChange(false);
  };
  const toggle = (scope: AgentScope, on: boolean) =>
    setScopes((now) => {
      const next = new Set(now);
      if (on) {
        next.add(scope);
      } else {
        next.delete(scope);
        // What builds on it goes with it.
        for (const each of CHOSEN) if (each.needs === scope) next.delete(each.scope);
      }
      return next;
    });

  const server =
    isNoviError(make.error) && make.error.code === "invalid-request"
      ? serverFieldErrors(make.error.details, "body")
      : {};
  const nameError = tried && name.trim() === "" ? t("A name is needed.") : server.name;
  const refusal = isNoviError(make.error) && make.error.code === "forbidden" ? make.error : null;
  const wrongPassword = refusal !== null && detail(refusal.details, "field") === "password";
  const signInAgain = refusal !== null && detail(refusal.details, "reason") === SIGN_IN_AGAIN;
  const passwordError =
    tried && needsPassword && password === ""
      ? t("Enter your password.")
      : wrongPassword
        ? refusal.message
        : server.password;
  const collectionError =
    tried && oneCollection && collectionId === null ? t("Choose a collection.") : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (make.busy) return;
    setTried(true);
    if (name.trim() === "" || (oneCollection && collectionId === null)) return;
    if (needsPassword && password === "") return;
    const body = {
      name: name.trim(),
      scopes: CHOSEN.map((each) => each.scope).filter((scope) => scopes.has(scope)),
      dataSourceIds: sourceId === EVERY_SOURCE ? null : [sourceId],
      collectionIds: oneCollection && collectionId !== null ? [collectionId] : null,
      expiresInDays: days,
      ...(needsPassword ? { password } : {}),
    };
    void make.run(() => call(tokenRoutes.create, { body }), {
      done: (answer) => {
        setMade({ secret: answer.secret, name: answer.token.name });
        onMade();
      },
      left: (end) => {
        if ("result" in end) {
          onMade();
          toast({
            tone: "error",
            title: t("“{name}” was made but not shown", { name: end.result.token.name }),
            description: t("Revoke it and make another."),
          });
        } else sayFailed(t("Novi could not make “{name}”", { name: body.name }), end.error);
      },
    });
    // The field's until it is sent: refused, it is typed again.
    setPassword("");
    setTried(false);
  };

  /** Signed in again: the form is as they left it, to be sent once more. */
  const signedInAgain = (person: Me) => {
    make.end();
    setAsking(false);
    rememberMe(person);
  };
  const signInThrough = ({ id, shape }: { id: string; shape: ProviderShape | null }) => {
    if (shape === "redirect") start.go(id);
    else if (shape === "credentials") setAsking(true);
    else {
      void again.run(
        ({ signal }) =>
          call(authRoutes.continueThrough, { params: { id }, body: { asked: true } }, { signal }),
        { done: signedInAgain },
      );
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast({ tone: "success", title: t("Copied") });
    } catch {
      toast({
        tone: "error",
        title: t("Novi could not copy it"),
        description: t("Select it and copy it."),
      });
    }
  };

  const offered = CHOSEN.filter((each) => policy.results === "rows" || !each.rows);
  const sourceOptions = [
    { value: EVERY_SOURCE, label: t("Every data source") },
    ...(sources.data?.datasources ?? []).map((source) => ({
      value: source.id,
      label: source.name,
    })),
  ];
  const address = new URL("/mcp", window.location.origin).toString();

  if (asking && provider && made === null) {
    const method = status.data?.methods.find((each) => each.id === provider.id);
    const label = method?.prompt?.name ?? t("User name");
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => (next ? onOpenChange(true) : close())}
        title={t("Sign in with {name}", { name: provider.name })}
        held={again.busy}
        late={lateLine(again)}
      >
        <CredentialsForm
          name={{ label, missing: t("{label} is needed.", { label }) }}
          busy={again.busy}
          error={again.error}
          onSend={(typed) => {
            if (again.busy) return false;
            void again.run(
              ({ signal }) =>
                call(
                  authRoutes.signInThrough,
                  { params: { id: provider.id }, body: typed },
                  { signal },
                ),
              { done: signedInAgain },
            );
            return true;
          }}
          beside={
            <Button
              data-while-held=""
              variant="quiet"
              onClick={() => {
                again.end();
                setAsking(false);
              }}
            >
              {t("Back")}
            </Button>
          }
        />
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={made ? made.name : t("New token")}
      description={made ? undefined : t("What an agent reads with this token leaves Novi.")}
      held={make.busy || again.busy}
      late={lateLine(make) ?? lateLine(again)}
    >
      {made ? (
        <div className="app-dialog-form">
          <Field label={t("Token")} help={t("Shown once.")}>
            <TextField
              readOnly
              value={made.secret}
              onFocus={(event) => event.currentTarget.select()}
              spellCheck={false}
              className="account__secret"
            />
          </Field>
          <Field label={t("Server address")}>
            <div className="account__copy-row">
              <TextField
                readOnly
                value={address}
                onFocus={(event) => event.currentTarget.select()}
                spellCheck={false}
              />
              <Button icon={<Copy />} onClick={() => void copy(address)}>
                {t("Copy")}
              </Button>
            </div>
          </Field>
          <DialogFooter>
            <Button onClick={close}>{t("Done")}</Button>
            <Button variant="primary" onClick={() => void copy(made.secret)} autoFocus>
              {t("Copy token")}
            </Button>
          </DialogFooter>
        </div>
      ) : (
        <form className="app-dialog-form" onSubmit={submit} noValidate>
          <Field label={t("Name")} error={nameError} required>
            <TextField
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
              maxLength={255}
            />
          </Field>
          <FieldSet legend={t("It may also")}>
            {offered.map((each) => (
              <Checkbox
                key={each.scope}
                checked={scopes.has(each.scope)}
                disabled={each.needs !== undefined && !scopes.has(each.needs)}
                onCheckedChange={(on) => toggle(each.scope, on)}
              >
                {each.label()}
              </Checkbox>
            ))}
          </FieldSet>
          <AdvancedOptions hasError={collectionError !== undefined}>
            <Field label={t("Data sources")}>
              <Select value={sourceId} onValueChange={setSourceId} options={sourceOptions} />
            </Field>
            <Checkbox checked={oneCollection} onCheckedChange={setOneCollection}>
              {t("Only one collection, and those inside it")}
            </Checkbox>
            {oneCollection ? (
              <Field label={t("Collection")} error={collectionError}>
                <CollectionPicker
                  value={collectionId}
                  onValueChange={(id) => setCollectionId(id)}
                  choosable={() => true}
                />
              </Field>
            ) : null}
            <Field label={t("Expires after")}>
              <Select
                value={String(days)}
                onValueChange={(value) => setDays(Number(value))}
                options={lifetimes(policy).map((day) => ({
                  value: String(day),
                  label: t("{count} days", { count: day }),
                }))}
              />
            </Field>
          </AdvancedOptions>
          {needsPassword ? (
            <>
              <input type="email" autoComplete="username" value={me.user.email} readOnly hidden />
              <Field label={t("Your password")} error={passwordError}>
                <PasswordField
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </Field>
            </>
          ) : null}
          {signInAgain ? (
            <div className="account__sign-in-again" role="alert">
              <p>{refusal.message}</p>
              {provider?.shape ? (
                <Button
                  icon={<LogIn />}
                  loading={start.leaving !== null || again.busy}
                  onClick={() => signInThrough(provider)}
                >
                  {t("Continue with {name}", { name: provider.name })}
                </Button>
              ) : null}
              <DialogError error={again.error} />
            </div>
          ) : (
            <DialogError
              error={
                make.error && !nameError && !server.scopes && !passwordError ? make.error : null
              }
            />
          )}
          <DialogFooter>
            <Button onClick={close}>{t("Cancel")}</Button>
            <Button type="submit" variant="primary" loading={make.busy}>
              {t("Make token")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}
