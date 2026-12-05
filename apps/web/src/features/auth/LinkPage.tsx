import { authRoutes, isNoviError } from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { CircleAlert, Link2Off } from "lucide-react";
import { type FormEvent, useState } from "react";
import { call } from "../../api/index.ts";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { formatDateTime } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import { tRich } from "../../i18n/rich.tsx";
import {
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Field,
  Loading,
  PasswordField,
  SkeletonText,
  serverFieldErrors,
  useToast,
} from "../../ui/index.ts";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { linkToken } from "./next.ts";
import { rememberSignIn } from "./session.ts";

/**
 * An invitation or password reset link (`/auth/invitation#token=...`,
 * `/auth/reset-password#token=...`): says what it is for and whom, takes a
 * new password, and signs the person in.
 */
export function LinkPage({ kind }: { kind: "invitation" | "password-reset" }) {
  useDocumentTitle(kind === "invitation" ? t("Accept invitation") : t("Choose a new password"));
  const token = linkToken(useRouterState({ select: (state) => state.location.hash }));
  const info = useQuery({
    queryKey: ["link", token],
    queryFn: () => call(authRoutes.inspectLink, { body: { token: token ?? "" } }),
    enabled: token !== null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  if (!token) {
    return (
      <AuthFrame>
        <EmptyState
          icon={<Link2Off />}
          title={t("This link is not complete")}
          description={t(
            "Copy the whole link you were sent, including the part after #token=, and open it again.",
          )}
          size="compact"
          headingLevel={1}
        />
      </AuthFrame>
    );
  }
  if (info.isPending) {
    return (
      <AuthFrame>
        <Loading>
          <SkeletonText lines={4} />
        </Loading>
      </AuthFrame>
    );
  }
  if (info.isError) {
    const expired = isNoviError(info.error) && info.error.code === "not-found";
    return (
      <AuthFrame>
        {expired ? (
          <EmptyState
            icon={<Link2Off />}
            title={t("This link no longer works")}
            description={info.error.message}
            action={
              <ButtonLink to="/auth/sign-in" search={{}}>
                {t("Go to sign in")}
              </ButtonLink>
            }
            size="compact"
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not read this link")}
            error={info.error}
            onRetry={() => void info.refetch()}
            size="compact"
            headingLevel={1}
          />
        )}
      </AuthFrame>
    );
  }
  return (
    <ChoosePassword
      token={token}
      kind={info.data.kind}
      name={info.data.name}
      email={info.data.email}
      expiresAt={info.data.expiresAt}
    />
  );
}

function ChoosePassword({
  token,
  kind,
  name,
  email,
  expiresAt,
}: {
  token: string;
  kind: "invitation" | "password-reset";
  name: string;
  email: string;
  expiresAt: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [tried, setTried] = useState(false);

  const complete = useMutation({
    mutationFn: () => call(authRoutes.completeLink, { body: { token, password } }),
    onSuccess: async (me) => {
      rememberSignIn(queryClient, me);
      window.history.replaceState(null, "", window.location.pathname);
      await navigate({ to: "/" });
      toast({
        tone: "success",
        title:
          kind === "invitation"
            ? t("Welcome to Novi, {name}", { name: me.user.name })
            : t("Password changed"),
        description: kind === "invitation" ? undefined : t("You were signed out everywhere else."),
      });
    },
  });

  const server =
    isNoviError(complete.error) && complete.error.code === "invalid-request"
      ? serverFieldErrors(complete.error.details, "body")
      : {};
  const passwordError =
    tried && password.length < 8 ? t("A password needs at least 8 characters.") : server.password;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (password.length < 8) return;
    complete.mutate();
  };

  return (
    <AuthFrame foot={t("This link works until {time}.", { time: formatDateTime(expiresAt) })}>
      <div className="auth__head">
        <h1 className="auth__title">
          {kind === "invitation" ? t("Welcome, {name}", { name }) : t("Choose a new password")}
        </h1>
        <p className="auth__lead">
          {kind === "invitation"
            ? tRich(
                "You were invited to Novi as {email}. Choose a password to finish; you sign in with your email and this password.",
                {
                  email: <strong>{email}</strong>,
                },
              )
            : tRich(
                "This link sets a new password for {email}. Your other sessions end when you save it.",
                {
                  email: <strong>{email}</strong>,
                },
              )}
        </p>
      </div>
      <form className="auth__form" onSubmit={submit} noValidate>
        <Field
          label={t("New password")}
          error={passwordError}
          help={t("At least 8 characters. Length is what makes a password strong.")}
        >
          <PasswordField
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoFocus
          />
        </Field>
        {/* The email, for password managers to file the new password under. */}
        <input type="email" autoComplete="username" value={email} readOnly hidden />
        {complete.error && !passwordError ? (
          <AuthAlert icon={<CircleAlert aria-hidden />}>{complete.error.message}</AuthAlert>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          className="auth__submit"
          loading={complete.isPending}
        >
          {kind === "invitation" ? t("Set password and sign in") : t("Save password and sign in")}
        </Button>
      </form>
    </AuthFrame>
  );
}
