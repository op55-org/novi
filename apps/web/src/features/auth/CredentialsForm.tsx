import { isNoviError } from "@novi/core";
import { type FormEvent, type ReactNode, useState } from "react";
import { t } from "../../i18n/index.ts";
import { Button, errorMessage, Field, PasswordField, TextField } from "../../ui/index.ts";
import { tryAgainIn, useWait } from "../../ui/rateLimit.ts";
import { AuthAlert } from "./AuthLayout.tsx";

/** A name and a password as they are sent. */
export interface TypedCredentials {
  name: string;
  password: string;
}

/**
 * A name and a password, sent together to whoever checks them: Novi, or a
 * provider that has people sign in on Novi's page. Says what is missing
 * before it sends, and how long to wait after too many attempts. The
 * password is the form's until it is sent, and is typed again to be sent
 * again: the page around it sends it (`onSend`) and keeps it nowhere.
 */
export function CredentialsForm({
  name,
  busy,
  error,
  onSend,
  beside,
}: {
  /** What the name is called, and what to say when it is missing. */
  name: { label: string; missing: string; email?: boolean };
  /** Whether what this form sent is on its way. */
  busy: boolean;
  /** Why what this form sent last did not sign anyone in. */
  error: unknown;
  /** Sends what was typed; false when it cannot now, and nothing was sent. */
  onSend: (typed: TypedCredentials) => boolean;
  /** A way out under the button. */
  beside?: ReactNode;
}) {
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [tried, setTried] = useState(false);
  const wait = useWait(error);
  const email = name.email === true;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Inside a dialog, a form around this one has not been sent.
    event.stopPropagation();
    if (busy || wait !== null) return;
    setTried(true);
    if (typed.trim() === "" || password === "") return;
    if (!onSend({ name: typed.trim(), password })) return;
    setPassword("");
    setTried(false);
  };

  return (
    <form className="auth__form" onSubmit={submit} noValidate>
      <Field label={name.label} error={tried && typed.trim() === "" ? name.missing : undefined}>
        <TextField
          type={email ? "email" : "text"}
          autoComplete="username"
          inputMode={email ? "email" : "text"}
          autoCapitalize="none"
          spellCheck={false}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          autoFocus
        />
      </Field>
      <Field
        label={t("Password")}
        error={tried && password === "" ? t("Enter your password.") : undefined}
      >
        <PasswordField
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </Field>
      {error && wait !== null ? (
        <AuthAlert>
          {t("Too many attempts to sign in.")} {tryAgainIn(wait)}
        </AuthAlert>
      ) : error && !(isNoviError(error) && error.code === "rate-limited") ? (
        <AuthAlert>{errorMessage(error)}</AuthAlert>
      ) : null}
      <Button
        type="submit"
        variant="primary"
        className="auth__submit"
        loading={busy}
        disabled={wait !== null}
      >
        {t("Sign in")}
      </Button>
      {beside}
    </form>
  );
}
