import {
  type AccessToken,
  AGENT_SCOPES,
  type AgentScope,
  isNoviError,
  type TokenPolicy,
  tokenRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Copy, KeyRound } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, apiQuery, call, keptRead } from "../../api/index.ts";
import { lateLine, useSayFailed, useSubmit } from "../../app/saving.tsx";
import { useUnread } from "../../app/shell/Page.tsx";
import { formatDate, formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogError,
  DialogFooter,
  ErrorState,
  Field,
  Loading,
  SkeletonText,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../ui/index.ts";
import {
  AgentChoicesFields,
  choicesMade,
  firstChoices,
  ProofFields,
  SignInAgainForm,
  sentChoices,
  useProof,
  useSignInAgain,
} from "./choices.tsx";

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
 * What agents act for the person with: the apps they allowed, and their
 * personal access tokens, each with what it may do and when it was last
 * used, ended here; the address to give an app that connects by signing
 * in; and a new token, made in a dialog that shows it once. Shown while
 * agents may connect, or while the person has any of these.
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
  const apps = tokens.filter((token) => token.app !== null);
  const personal = tokens.filter((token) => token.app === null);
  return (
    <section className="account__group" aria-label={t("Tokens")}>
      {policy.enabled && policy.signingIn ? <ServerAddress /> : null}
      {apps.length > 0 ? (
        <ul className="account__tokens" aria-label={t("Connected apps")}>
          {apps.map((app) => (
            <TokenRow key={app.id} token={app} onRevoke={() => setRevoking(app)} />
          ))}
        </ul>
      ) : null}
      {personal.length > 0 ? (
        <ul className="account__tokens" aria-label={t("Tokens")}>
          {personal.map((token) => (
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
        {...endingWords(revoking)}
        onConfirm={async () => {
          if (!revoking) return;
          await call(tokenRoutes.revoke, { params: { id: revoking.id } });
          await refresh();
        }}
      />
    </section>
  );
}

/** What a dialog that ends a token asks: revoking a personal one, or disconnecting an app. */
export function endingWords(token: AccessToken | null): {
  title: string;
  description: string;
  confirmLabel: string;
} {
  const name = token?.name ?? "";
  return token === null || token.app === null
    ? {
        title: t("Revoke “{name}”?", { name }),
        description: t("Agents using it are refused from their next request."),
        confirmLabel: t("Revoke"),
      }
    : {
        title: t("Disconnect “{name}”?", { name }),
        description: t("It is refused from its next request. It can ask you again."),
        confirmLabel: t("Disconnect"),
      };
}

/**
 * Which app holds a token, by what Novi knows of it: the host of the
 * address it is identified by, or the host its person was sent back to.
 * Its name is its own word. Nothing for a personal token.
 */
export function appOf(token: AccessToken): string[] {
  if (token.app === null) return [];
  const { address, sentTo } = token.app;
  return [address === null ? sentTo : (hostOf(address) ?? sentTo)];
}

function hostOf(address: string): string | null {
  try {
    return new URL(address).host;
  } catch {
    return null;
  }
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
  const date = formatDate(token.createdAt);
  const facts = [
    ...appOf(token),
    ...abilitiesOf(token.scopes),
    ...limitsOf(token),
    token.app === null ? t("Made {date}", { date }) : t("Connected {date}", { date }),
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
          {token.app === null ? t("Revoke") : t("Disconnect")}
        </Button>
      ) : (
        <Badge>
          {token.revokedAt === null
            ? t("Expired")
            : token.app === null
              ? t("Revoked")
              : t("Disconnected")}
        </Badge>
      )}
    </li>
  );
}

/** The address an agent, or an app that connects by signing in, is given. */
const serverAddress = () => new URL("/mcp", window.location.origin).toString();

/** Copies `text`, and says so, or says what to do when the browser will not. */
function useCopy(): (text: string) => Promise<void> {
  const toast = useToast();
  return async (text) => {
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
}

/** The server's address, to copy into an app or an agent's settings. */
function ServerAddress() {
  const copy = useCopy();
  const address = serverAddress();
  return (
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
  );
}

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
  const copy = useCopy();
  const sayFailed = useSayFailed();
  const make = useSubmit();
  const proof = useProof(make.error);
  // Signed in again: the form is as they left it, to be sent once more.
  const again = useSignInAgain(BACK_TO_NEW_TOKEN, make.end);
  const [name, setName] = useState("");
  const [choices, setChoices] = useState(() => firstChoices(policy));
  const [tried, setTried] = useState(false);
  const [made, setMade] = useState<{ secret: string; name: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    proof.setPassword("");
    setChoices(firstChoices(policy));
    setTried(false);
    setMade(null);
    again.end();
  }, [open]);

  const close = () => {
    make.end();
    again.end();
    setMade(null);
    onOpenChange(false);
  };

  const server =
    isNoviError(make.error) && make.error.code === "invalid-request"
      ? serverFieldErrors(make.error.details, "body")
      : {};
  const nameError = tried && name.trim() === "" ? t("A name is needed.") : server.name;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (make.busy) return;
    setTried(true);
    if (name.trim() === "" || !choicesMade(choices) || proof.missing) return;
    const body = { name: name.trim(), ...sentChoices(choices), ...proof.sent };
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
    proof.setPassword("");
    setTried(false);
  };

  if (again.asking !== null && made === null) {
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => (next ? onOpenChange(true) : close())}
        title={t("Sign in with {name}", { name: again.asking.name })}
        held={again.busy}
        late={again.late}
      >
        <SignInAgainForm again={again} />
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
      late={lateLine(make) ?? again.late}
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
          <ServerAddress />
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
          <AgentChoicesFields
            choices={choices}
            onChange={setChoices}
            policy={policy}
            offered={AGENT_SCOPES.filter((scope) => policy.results === "rows" || !holdsRows(scope))}
            tried={tried}
          />
          <ProofFields proof={proof} error={make.error} tried={tried} again={again} />
          <DialogError
            error={make.error && !nameError && !server.scopes && !proof.refused ? make.error : null}
          />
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

/** Whether a scope gives nothing where results hold names and structure alone. */
const holdsRows = (scope: AgentScope) => scope === "data:read" || scope === "data:sql";
