import "./account.css";
import { isNoviError, meRoutes } from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { call, meQuery, useMe } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { themeOptions } from "../../app/shell/UserMenu.tsx";
import { type ThemePreference, useThemePreference } from "../../app/theme.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Badge,
  Button,
  Card,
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
import { rememberSignIn, useSignOut } from "../auth/session.ts";

/** The signed-in person's own settings: name, password, theme, and sessions. */
export function AccountPage() {
  const me = useMe();
  return (
    <Page title={t("Account")} width="narrow">
      <PageHeader
        title={t("Account")}
        description={t("Your name, your password, and how Novi looks for you.")}
      />
      <div className="account">
        <Card title={t("Profile")}>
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
            {me.user.lastSignInAt ? (
              <>
                <dt>{t("Last signed in")}</dt>
                <dd>{formatDateTime(me.user.lastSignInAt)}</dd>
              </>
            ) : null}
          </dl>
          <NameForm />
        </Card>
        <Card title={t("Password")} description={t("Changing it signs you out everywhere else.")}>
          <PasswordForm />
        </Card>
        <Card title={t("Appearance")}>
          <ThemeChoice />
        </Card>
        <Card title={t("Sessions")}>
          <Sessions />
        </Card>
      </div>
    </Page>
  );
}

function NameForm() {
  const me = useMe();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(me.user.name);
  useEffect(() => setName(me.user.name), [me.user.name]);

  const save = useMutation({
    mutationFn: () => call(meRoutes.update, { body: { name: name.trim() } }),
    onSuccess: (updated) => {
      queryClient.setQueryData(meQuery().queryKey, updated);
      toast({ tone: "success", title: t("Saved") });
    },
  });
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
        if (!empty) save.mutate();
      }}
    >
      <Field
        label={t("Name")}
        error={empty ? t("A name is needed.") : server.name}
        help={t("People see it on what you make and change.")}
      >
        <TextField
          value={name}
          onChange={(event) => setName(event.target.value)}
          autoComplete="name"
          maxLength={255}
        />
      </Field>
      <DialogError error={save.isError && !server.name ? save.error : null} />
      <div className="account__form-actions">
        <Button
          type="submit"
          variant="primary"
          loading={save.isPending}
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
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [tried, setTried] = useState(false);

  const change = useMutation({
    mutationFn: () =>
      call(meRoutes.changePassword, { body: { currentPassword: current, newPassword: next } }),
    onSuccess: (me) => {
      rememberSignIn(queryClient, me);
      setCurrent("");
      setNext("");
      setTried(false);
      toast({
        tone: "success",
        title: t("Password changed"),
        description: t("You were signed out everywhere else."),
      });
    },
  });

  const wrongCurrent = isNoviError(change.error) && change.error.code === "forbidden";
  const server =
    isNoviError(change.error) && change.error.code === "invalid-request"
      ? serverFieldErrors(change.error.details, "body")
      : {};
  const currentError =
    tried && current === ""
      ? t("Enter your current password.")
      : wrongCurrent
        ? change.error?.message
        : server.currentPassword;
  const nextError =
    tried && next.length < 8 ? t("A password needs at least 8 characters.") : server.newPassword;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (current === "" || next.length < 8) return;
    change.mutate();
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
      <Field
        label={t("New password")}
        error={nextError}
        help={t("At least 8 characters. Length is what makes a password strong.")}
      >
        <PasswordField
          autoComplete="new-password"
          value={next}
          onChange={(event) => setNext(event.target.value)}
        />
      </Field>
      <DialogError error={change.isError && !currentError && !nextError ? change.error : null} />
      <div className="account__form-actions">
        <Button type="submit" variant="primary" loading={change.isPending}>
          {t("Change password")}
        </Button>
      </div>
    </form>
  );
}

function ThemeChoice() {
  const [theme, setTheme] = useThemePreference();
  return (
    <Field
      label={t("Theme")}
      help={t(
        "Applies to this browser. Same as system follows your computer's light or dark setting.",
      )}
    >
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
  const signOut = useSignOut();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <p className="account__note">
        {t(
          "Signing out everywhere ends your sessions on every device and browser, this one included. Do it if you signed in on a computer that is not yours.",
        )}
      </p>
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
        <Button variant="danger" onClick={() => setConfirming(true)}>
          {t("Sign out everywhere")}
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        tone="danger"
        title={t("Sign out everywhere?")}
        description={t(
          "Every session of yours ends, on every device and browser, this one included. You will need your password to sign in again.",
        )}
        confirmLabel={t("Sign out everywhere")}
        onConfirm={() => signOut({ everywhere: true })}
      />
    </>
  );
}
