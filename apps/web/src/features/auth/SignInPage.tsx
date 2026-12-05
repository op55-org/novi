import { authRoutes, isNoviError } from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { CircleAlert, Clock, LogIn } from "lucide-react";
import { type FormEvent, useState } from "react";
import { authStatusQuery, call } from "../../api/index.ts";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { Button, Field, PasswordField, TextField, useToast } from "../../ui/index.ts";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { tryAgainIn, useWait } from "./rateLimit.ts";
import { rememberSignIn } from "./session.ts";

const route = getRouteApi("/auth/sign-in");

/** Email and password, and the other ways to sign in that the server lists. */
export function SignInPage() {
  useDocumentTitle(t("Sign in"));
  const { next } = route.useSearch();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const status = useQuery({ ...authStatusQuery(), staleTime: 60_000 });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [tried, setTried] = useState(false);

  const signIn = useMutation({
    mutationFn: () => call(authRoutes.signIn, { body: { email: email.trim(), password } }),
    onSuccess: async (me) => {
      rememberSignIn(queryClient, me);
      await navigate({ href: next ?? "/" });
    },
  });
  const wait = useWait(signIn.error);

  const methods = status.data?.methods ?? [];
  const passwords = methods.some((method) => method.shape === "credentials");
  const providers = methods.filter((method) => method.shape === "redirect");
  const siteName = status.data?.siteName ?? "Novi";

  const emailError = tried && email.trim() === "" ? t("Enter your email address.") : undefined;
  const passwordError = tried && password === "" ? t("Enter your password.") : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (email.trim() === "" || password === "" || wait !== null) return;
    signIn.mutate();
  };

  const failure = signIn.error;
  return (
    <AuthFrame
      foot={t("Forgot your password? Ask an administrator for a link to choose a new one.")}
    >
      <div className="auth__head">
        <h1 className="auth__title">{t("Sign in to {site}", { site: siteName })}</h1>
      </div>

      {providers.length > 0 ? (
        <div className="auth__providers">
          {providers.map((provider) => (
            <Button
              key={provider.id}
              icon={<LogIn />}
              onClick={() =>
                toast({
                  tone: "info",
                  title: t("Signing in with {name} is not available yet.", { name: provider.name }),
                })
              }
            >
              {t("Continue with {name}", { name: provider.name })}
            </Button>
          ))}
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
            <AuthAlert icon={<Clock aria-hidden />}>
              {t("Too many attempts to sign in.")} {tryAgainIn(wait)}
            </AuthAlert>
          ) : failure && !(isNoviError(failure) && failure.code === "rate-limited") ? (
            <AuthAlert icon={<CircleAlert aria-hidden />}>{failure.message}</AuthAlert>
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
        <AuthAlert icon={<CircleAlert aria-hidden />}>
          {t("No way to sign in is set up here. Ask the person who runs Novi.")}
        </AuthAlert>
      ) : null}
    </AuthFrame>
  );
}
