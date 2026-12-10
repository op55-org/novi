import { authRoutes, isNoviError, type SignInMethod } from "@novi/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { LogIn } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { authStatusQuery, call } from "../../api/index.ts";
import { useKeptWork } from "../../app/keep.ts";
import { useSubmit } from "../../app/saving.tsx";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { Button, errorMessage, Field, Notice, PasswordField, TextField } from "../../ui/index.ts";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { goAway } from "./away.ts";
import { failureWords } from "./failures.ts";
import { tryAgainIn, useWait } from "./rateLimit.ts";
import { useSession } from "./session.ts";

const route = getRouteApi("/auth/sign-in");

/**
 * Email and password, and the providers the server lists. Reached because
 * the person's session ended, it says so, and whether their unsaved work
 * waits for them; a sign-in through a provider that did not sign them in
 * comes back here, and the page says why.
 */
export function SignInPage() {
  useDocumentTitle(t("Sign in"));
  const { next, failed, provider: failedProvider } = route.useSearch();
  const navigate = route.useNavigate();
  const session = useSession();
  const status = useQuery({ ...authStatusQuery(), staleTime: 60_000 });
  const keep = useKeptWork();
  // Read once: whose work the tab keeps changes only when someone signs in, which leaves this page.
  const [waiting] = useState(() => keep.waiting());
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [tried, setTried] = useState(false);

  // A failure the address names is the answer to the last attempt: one started since replaces it.
  const dropFailure = () => {
    if (failed !== undefined) void navigate({ search: { next }, replace: true });
  };

  const signIn = useMutation({
    mutationFn: () => call(authRoutes.signIn, { body: { email: email.trim(), password } }),
    onSuccess: (me) => session.signedIn(me, session.whereAfterSignIn(me, next)),
  });
  const wait = useWait(signIn.error);

  const start = useStartProvider(next);

  const methods = status.data?.methods ?? [];
  const passwords = methods.some((method) => method.shape === "credentials");
  const providers = methods.filter((method) => method.shape === "redirect");
  const siteName = status.data?.siteName ?? "Novi";
  const failedName = providers.find((method) => method.id === failedProvider)?.name;

  const emailError = tried && email.trim() === "" ? t("Enter your email address.") : undefined;
  const passwordError = tried && password === "" ? t("Enter your password.") : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (email.trim() === "" || password === "" || wait !== null) return;
    dropFailure();
    signIn.mutate();
  };

  const failure = signIn.error;
  return (
    <AuthFrame foot={passwords ? t("Forgot your password? Ask an administrator.") : undefined}>
      <div className="auth__head">
        <h1 className="auth__title">{t("Sign in to {site}", { site: siteName })}</h1>
      </div>

      {waiting ? (
        <Notice role="status">
          {waiting.work
            ? `${t("Your session ended. Sign in to go on.")} ${t("Your unsaved changes are kept.")}`
            : t("Your session ended. Sign in to go on.")}
        </Notice>
      ) : null}

      {failed !== undefined ? <AuthAlert>{failureWords(failed, failedName)}</AuthAlert> : null}

      {providers.length > 0 ? (
        <div className="auth__providers">
          {providers.map((provider) => (
            <ProviderButton
              key={provider.id}
              provider={provider}
              busy={start.going === provider.id}
              onStart={() => {
                dropFailure();
                start.go(provider.id);
              }}
            />
          ))}
          {start.error ? <StartError error={start.error} /> : null}
          {passwords ? <p className="auth__or">{t("or")}</p> : null}
        </div>
      ) : null}

      {passwords || status.isPending ? (
        <form className="auth__form" onSubmit={submit} noValidate>
          <Field label={t("Email")} error={emailError}>
            <TextField
              type="email"
              autoComplete="username"
              inputMode="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoFocus
            />
          </Field>
          <Field label={t("Password")} error={passwordError}>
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
            <AuthAlert>{failure.message}</AuthAlert>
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
        </form>
      ) : providers.length === 0 ? (
        <AuthAlert>
          {t("No way to sign in is set up here. Ask the person who runs Novi.")}
        </AuthAlert>
      ) : null}
    </AuthFrame>
  );
}

function ProviderButton({
  provider,
  busy,
  onStart,
}: {
  provider: SignInMethod;
  busy: boolean;
  onStart: () => void;
}) {
  return (
    <Button icon={<LogIn />} loading={busy} onClick={onStart}>
      {t("Continue with {name}", { name: provider.name })}
    </Button>
  );
}

function StartError({ error }: { error: unknown }) {
  const wait = useWait(error);
  if (wait !== null) {
    return (
      <AuthAlert>
        {t("Too many attempts to sign in.")} {tryAgainIn(wait)}
      </AuthAlert>
    );
  }
  return <AuthAlert>{errorMessage(error)}</AuthAlert>;
}

/**
 * Starting a sign-in through a provider: one at a time, and once the
 * server has said where to go, the browser is on its way and the button
 * stays working, so pressing it again starts nothing. Coming back to the
 * page from the browser's history lets the person start again.
 */
function useStartProvider(next: string | undefined) {
  const submit = useSubmit();
  const [leaving, setLeaving] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const [nowhere, setNowhere] = useState(false);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(null);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const go = (id: string) => {
    if (leaving !== null || submit.busy) return;
    setAsked(id);
    setNowhere(false);
    void submit.run(
      (attempt) =>
        call(
          authRoutes.startProvider,
          { params: { id }, body: next === undefined ? {} : { next } },
          { signal: attempt.signal },
        ),
      {
        done: ({ redirectUrl }) => {
          if (goAway(redirectUrl)) setLeaving(id);
          else setNowhere(true);
        },
      },
    );
  };
  return {
    go,
    going: leaving ?? (submit.busy ? asked : null),
    error: nowhere
      ? new Error(t("This way of signing in is not set up correctly. Tell an administrator."))
      : submit.error,
  };
}
