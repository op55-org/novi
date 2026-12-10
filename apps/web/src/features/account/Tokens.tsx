import {
  type AccessToken,
  type AgentScope,
  datasourceRoutes,
  isNoviError,
  type TokenPolicy,
  tokenRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, apiQuery, call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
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
  Select,
  SkeletonText,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../ui/index.ts";
import { CollectionPicker } from "../collections/CollectionPicker.tsx";

/**
 * The person's personal access tokens, which agents connect with: each
 * with what it may do and when it was last used, revoked here; and a new
 * one, made in a dialog that shows it once. Shown while agents may
 * connect, or while the person has tokens.
 */
export function Tokens() {
  const list = useQuery(apiQuery(tokenRoutes.list));
  const [making, setMaking] = useState(false);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: apiKey(tokenRoutes.list) });

  if (list.isPending) {
    return (
      <section className="account__group" aria-label={t("Tokens")}>
        <Loading label={t("Loading your tokens")}>
          <SkeletonText lines={2} />
        </Loading>
      </section>
    );
  }
  if (list.isError) {
    return (
      <section className="account__group" aria-label={t("Tokens")}>
        <ErrorState
          size="compact"
          align="start"
          title={t("Novi could not load your tokens")}
          error={list.error}
          onRetry={() => void list.refetch()}
          retrying={list.isRefetching}
          headingLevel={2}
        />
      </section>
    );
  }
  const { policy, tokens } = list.data;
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

/** What a token is limited to, by the names the person may still see. */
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
      : [t("Only in {names}", { names: collections.join(", ") })]),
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
  const expired = new Date(token.expiresAt).getTime() <= Date.now();
  const live = token.revokedAt === null && !expired;
  const facts = [
    ...abilitiesOf(token.scopes),
    ...limitsOf(token),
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

/** The lifetimes offered, in days, up to the longest the administrator allows. */
function lifetimes(policy: TokenPolicy): number[] {
  const days = [1, 7, 30, 90, 180, 365, policy.tokenDefaultDays, policy.tokenMaxDays];
  return [...new Set(days)].filter((day) => day <= policy.tokenMaxDays).sort((a, b) => a - b);
}

/** The scopes a person chooses among; reading is every token's. */
const CHOSEN: { scope: AgentScope; label: () => string; needs?: AgentScope; rows?: true }[] = [
  { scope: "data:read", label: () => t("Run queries and see rows"), rows: true },
  { scope: "data:sql", label: () => t("Write SQL"), needs: "data:read", rows: true },
  { scope: "drafts:write", label: () => t("Save drafts for me to open") },
  { scope: "content:publish", label: () => t("Publish its drafts"), needs: "drafts:write" },
];

/**
 * Makes a token: a name, what it may do, and, behind Advanced options,
 * what it is limited to and how long it lives. Once made, it is shown
 * once, with Copy and the address agents connect to. While it is being
 * made the dialog holds, so the token is not lost to a closed dialog.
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
  const make = useSubmit();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ReadonlySet<AgentScope>>(new Set());
  const [sourceId, setSourceId] = useState<string>("");
  const [oneCollection, setOneCollection] = useState(false);
  const [collectionId, setCollectionId] = useState<string | null>(null);
  const [days, setDays] = useState(policy.tokenDefaultDays);
  const [tried, setTried] = useState(false);
  const [made, setMade] = useState<{ secret: string; name: string } | null>(null);
  const sources = useQuery({ ...apiQuery(datasourceRoutes.list), enabled: open && made === null });

  useEffect(() => {
    if (!open) return;
    setName("");
    setScopes(new Set());
    setSourceId("");
    setOneCollection(false);
    setCollectionId(null);
    setDays(policy.tokenDefaultDays);
    setTried(false);
    setMade(null);
  }, [open]);

  const close = () => {
    make.end();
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
  const collectionError =
    tried && oneCollection && collectionId === null ? t("Choose a collection.") : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || (oneCollection && collectionId === null)) return;
    const body = {
      name: name.trim(),
      scopes: CHOSEN.map((each) => each.scope).filter((scope) => scopes.has(scope)),
      dataSourceIds: sourceId === "" ? null : [sourceId],
      collectionIds: oneCollection && collectionId !== null ? [collectionId] : null,
      expiresInDays: days,
    };
    void make.run(() => call(tokenRoutes.create, { body }), {
      done: (answer) => {
        setMade({ secret: answer.secret, name: answer.token.name });
        onMade();
      },
      doneAfterLeaving: (answer) => {
        onMade();
        toast({
          tone: "error",
          title: t("“{name}” was made but not shown", { name: answer.token.name }),
          description: t("Revoke it and make another."),
        });
      },
    });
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
    { value: "", label: t("Every data source") },
    ...(sources.data?.datasources ?? []).map((source) => ({
      value: source.id,
      label: source.name,
    })),
  ];
  const address = new URL("/mcp", window.location.origin).toString();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={made ? made.name : t("New token")}
      description={made ? undefined : t("What an agent reads with this token leaves Novi.")}
      held={make.busy}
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
              {t("Only one collection, and what it holds")}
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
          <DialogError error={make.error && !nameError && !server.scopes ? make.error : null} />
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
