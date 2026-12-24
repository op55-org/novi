import { isNoviError, type Me } from "@novi/core";
import { useMutation } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { t } from "../../i18n/index.ts";
import { Button, errorMessage, Field, PasswordField, TextField } from "../../ui/index.ts";
import { tryAgainIn, useWait } from "../../ui/rateLimit.ts";
import { AuthAlert } from "./AuthLayout.tsx";

/**
 * A name and a password, sent together to whoever checks them: Novi, or a
 * provider that has people sign in on Novi's page. Says what is missing
 * before it sends, and how long to wait after too many attempts.
 */
export function CredentialsForm({
  name,
  send,
  onTry,
  onSignedIn,
  beside,
}: {
  /** What the name is called, and what to say when it is missing. */
  name: { label: string; missing: string; email?: boolean };
  send: (typed: { name: string; password: string }) => Promise<Me>;
  /** An attempt is about to be sent. */
  onTry?: () => void;
  onSignedIn: (me: Me) => void;
  /** A way out under the button. */
  beside?: ReactNode;
}) {
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [tried, setTried] = useState(false);
  const signIn = useMutation({ mutationFn: send, onSuccess: onSignedIn });
  const wait = useWait(signIn.error);
  const email = name.email === true;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Inside a dialog, a form around this one has not been sent.
    event.stopPropagation();
    setTried(true);
    if (typed.trim() === "" || password === "" || wait !== null || signIn.isPending) return;
    onTry?.();
    signIn.mutate({ name: typed.trim(), password });
  };

  const failure = signIn.error;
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
      {failure && wait !== null ? (
        <AuthAlert>
          {t("Too many attempts to sign in.")} {tryAgainIn(wait)}
        </AuthAlert>
      ) : failure && !(isNoviError(failure) && failure.code === "rate-limited") ? (
        <AuthAlert>{errorMessage(failure)}</AuthAlert>
      ) : null}
      <Button
        type="submit"
        variant="primary"
        className="auth__submit"
        loading={signIn.isPending}
        disabled={wait !== null}
      >
        {t("Sign in")}
      </Button>
      {beside}
    </form>
  );
}
