import { Subscriptions } from "../subscriptions/List.tsx";
import "./account.css";
import { isNoviError, type Me, meRoutes, tokenRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiKey, call, useMe } from "../../api/index.ts";
import { useSayEnded, useSayFailed, useSubmit } from "../../app/saving.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { themeOptions } from "../../app/shell/UserMenu.tsx";
import { type ThemePreference, useThemePreference } from "../../app/theme.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { locale, t } from "../../i18n/index.ts";
import {
  Badge,
  Button,
  ConfirmDialog,
  DialogError,
  Field,
  PageHeader,
  PasswordField,
  SegmentedControl,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../ui/index.ts";
import { rememberMe, useSignOut } from "../auth/session.ts";
import { Drafts } from "./Drafts.tsx";
import { RevokeTokensChoice, Tokens, useLiveTokens } from "./Tokens.tsx";

/**
 * The signed-in person's own settings: who they are, how they sign in, and
 * their name; their password, where they have one of their own; the theme;
 * their sessions; their tokens for agents, and the drafts agents saved for
 * them. Each group is told apart by the space around it; its labels and
 * buttons say what it is. Changing the password and signing out everywhere
 * each offer, checked at first, to revoke the person's tokens too: what a
 * session someone took made goes with it.
 */
export function AccountPage() {
  const me = useMe();
  return (
    <Page title={t("Account")} width="narrow">
      <PageHeader title={t("Account")} />
      <div className="account">
        <section className="account__group" aria-label={t("Profile")}>
          <dl className="account__facts">
            <dt>{t("Email")}</dt>
            <dd>{me.user.email}</dd>
            <dt>{t("Groups")}</dt>
            <dd className="account__groups">
              {me.groups.map((group) => (
                <Badge
                  key={group.id}
                  tone={me.isAdmin && group.name === "Administrators" ? "bay" : "neutral"}
                >
                  {group.name}
                </Badge>
              ))}
            </dd>
            {signInWays(me) ? (
              <>
                <dt>{t("Signs in with")}</dt>
                <dd>{signInWays(me)}</dd>
              </>
            ) : null}
            {me.user.lastSignInAt ? (
              <>
                <dt>{t("Last signed in")}</dt>
                <dd>{formatDateTime(me.user.lastSignInAt)}</dd>
              </>
            ) : null}
          </dl>
          <NameForm />
        </section>
        {me.signIn.canChangePassword ? (
          <section className="account__group" aria-label={t("Password")}>
            <PasswordForm />
          </section>
        ) : null}
        <section className="account__group" aria-label={t("Theme")}>
          <ThemeChoice />
        </section>
        <section className="account__group" aria-label={t("Sessions")}>
          <Sessions />
        </section>
        <Subscriptions />
        <Tokens />
        <Drafts />
      </div>
    </Page>
  );
}

/**
 * How the person signs in: their password, if they have one they may use,
 * and their providers; null for neither (they came in by a recovery link).
 */
function signInWays(me: Me): string | null {
  const ways = [
    ...(me.signIn.password ? [t("Password")] : []),
    ...me.signIn.providers.map((provider) => provider.name),
  ];
  if (ways.length === 0) return null;
  return new Intl.ListFormat(locale(), { type: "conjunction" }).format(ways);
}

function NameForm() {
  const me = useMe();
  const queryClient = useQueryClient();
  const toast = useToast();
  const say = useSayEnded();
  const save = useSubmit();
  // The name in the field, and whether the person typed in it since the
  // server's name was taken: a newer name is taken only while they have not.
  const [held, setHeld] = useState({ base: me.user.name, name: me.user.name, typed: false });
  if (me.user.name !== held.base && !held.typed) {
    setHeld({ base: me.user.name, name: me.user.name, typed: false });
  }
  const name = held.name;

  const empty = name.trim() === "";
  const server =
    isNoviError(save.error) && save.error.code === "invalid-request"
      ? serverFieldErrors(save.error.details, "body")
      : {};

  return (
    <form
      className="account__form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (empty) return;
        const sent = name.trim();
        void save.run(() => call(meRoutes.update, { body: { name: sent } }), {
          done: (updated) => {
            rememberMe(queryClient, updated);
            // What was typed since it was sent stays typed.
            setHeld((current) =>
              current.name.trim() === sent
                ? { base: updated.user.name, name: updated.user.name, typed: false }
                : { ...current, base: updated.user.name },
            );
            toast({ tone: "success", title: t("Saved") });
          },
          left: (end) => {
            if ("result" in end) rememberMe(queryClient, end.result);
            say(
              { saved: () => t("Saved your name"), failed: t("Novi could not save your name") },
              end,
            );
          },
        });
      }}
    >
      <Field label={t("Name")} error={empty ? t("A name is needed.") : server.name}>
        <TextField
          value={name}
          onChange={(event) => {
            const typed = event.target.value;
            setHeld((current) => ({ ...current, name: typed, typed: true }));
          }}
          autoComplete="name"
          maxLength={255}
        />
      </Field>
      <DialogError error={save.error && !server.name ? save.error : null} />
      <div className="account__form-actions">
        <Button
          type="submit"
          variant="primary"
          loading={save.busy}
          disabled={empty || name.trim() === me.user.name}
        >
          {t("Save name")}
        </Button>
      </div>
    </form>
  );
}

function PasswordForm() {
  const me = useMe();
  const queryClient = useQueryClient();
  const toast = useToast();
  const sayFailed = useSayFailed();
  const change = useSubmit();
  const liveTokens = useLiveTokens();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [revokeTokens, setRevokeTokens] = useState(true);
  const [tried, setTried] = useState(false);

  const wrongCurrent = isNoviError(change.error) && change.error.code === "forbidden";
  const server =
    isNoviError(change.error) && change.error.code === "invalid-request"
      ? serverFieldErrors(change.error.details, "body")
      : {};
  const currentError =
    tried && current === ""
      ? t("Enter your current password.")
      : wrongCurrent && change.error instanceof Error
        ? change.error.message
        : server.currentPassword;
  const nextError =
    tried && next.length < 8 ? t("A password needs at least 8 characters.") : server.newPassword;

  const changed = (revoked: boolean) => {
    if (revoked) void queryClient.invalidateQueries({ queryKey: apiKey(tokenRoutes.list) });
    toast({
      tone: "success",
      title: t("Password changed"),
      description: revoked
        ? t("You were signed out everywhere else, and your tokens were revoked.")
        : t("You were signed out everywhere else."),
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (change.busy) return;
    setTried(true);
    if (current === "" || next.length < 8) return;
    const body = { currentPassword: current, newPassword: next, revokeTokens };
    // What the toast says is what was sent: the person had tokens and chose to revoke them.
    const revoking = revokeTokens && liveTokens !== 0;
    void change.run(() => call(meRoutes.changePassword, { body }), {
      done: (updated) => {
        rememberMe(queryClient, updated);
        setRevokeTokens(true);
        changed(revoking);
      },
      left: (end) => {
        if ("result" in end) {
          rememberMe(queryClient, end.result);
          changed(revoking);
        } else sayFailed(t("Novi could not change your password"), end.error);
      },
    });
    // The fields' until they are sent: refused, both are typed again.
    setCurrent("");
    setNext("");
    setTried(false);
  };

  return (
    <form className="account__form" onSubmit={submit} noValidate>
      <input type="email" autoComplete="username" value={me.user.email} readOnly hidden />
      <Field label={t("Current password")} error={currentError}>
        <PasswordField
          autoComplete="current-password"
          value={current}
          onChange={(event) => setCurrent(event.target.value)}
        />
      </Field>
      <Field label={t("New password")} error={nextError} help={t("At least 8 characters.")}>
        <PasswordField
          autoComplete="new-password"
          value={next}
          onChange={(event) => setNext(event.target.value)}
        />
      </Field>
      <RevokeTokensChoice
        count={liveTokens}
        checked={revokeTokens}
        onCheckedChange={setRevokeTokens}
      />
      <DialogError error={change.error && !currentError && !nextError ? change.error : null} />
      <div className="account__form-actions">
        <Button type="submit" loading={change.busy}>
          {t("Change password")}
        </Button>
      </div>
    </form>
  );
}

function ThemeChoice() {
  const [theme, setTheme] = useThemePreference();
  return (
    <Field label={t("Theme")}>
      <SegmentedControl
        label={t("Theme")}
        value={theme}
        onValueChange={(value) => setTheme(value as ThemePreference)}
        options={themeOptions()}
      />
    </Field>
  );
}

function Sessions() {
  const me = useMe();
  const signOut = useSignOut();
  const toast = useToast();
  const liveTokens = useLiveTokens();
  const [confirming, setConfirming] = useState(false);
  const [revokeTokens, setRevokeTokens] = useState(true);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div className="account__sessions">
        <Button
          icon={<LogOut />}
          loading={busy}
          onClick={() => {
            setBusy(true);
            signOut().catch((error: unknown) => {
              setBusy(false);
              toast({
                tone: "error",
                title: t("Novi could not sign you out"),
                description: error instanceof Error ? error.message : undefined,
              });
            });
          }}
        >
          {t("Sign out")}
        </Button>
        <Button
          onClick={() => {
            setRevokeTokens(true);
            setConfirming(true);
          }}
        >
          {t("Sign out everywhere")}
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        tone="danger"
        title={t("Sign out everywhere?")}
        description={
          me.signIn.password
            ? t(
                "Every session of yours ends, on every device and browser, this one included. You will need your password to sign in again.",
              )
            : t(
                "Every session of yours in Novi ends, on every device and browser, this one included.",
              )
        }
        confirmLabel={t("Sign out everywhere")}
        onConfirm={() => signOut({ everywhere: true, revokeTokens })}
      >
        <RevokeTokensChoice
          count={liveTokens}
          checked={revokeTokens}
          onCheckedChange={setRevokeTokens}
        />
      </ConfirmDialog>
    </>
  );
}
