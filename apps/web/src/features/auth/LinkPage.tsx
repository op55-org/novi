import { authRoutes, isNoviError, type Me } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { formatDateTime } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import { tRich } from "../../i18n/rich.tsx";
import {
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  errorMessage,
  Field,
  Loading,
  PasswordField,
  SkeletonText,
  serverFieldErrors,
} from "../../ui/index.ts";
import { RevokeTokensChoice } from "../account/Tokens.tsx";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { linkToken } from "./next.ts";
import { useSession } from "./session.ts";

/**
 * An invitation or password reset link (`/auth/invitation#token=...`,
 * `/auth/reset-password#token=...`): says what it is for and whom, takes a
 * new password, and signs the person in. Where the person has tokens for
 * agents, it offers, checked at first, to revoke them too, as a change of
 * password does: a reset is the strongest sign the account was lost.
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
          title={t("This link is not complete")}
          description={t("Open the whole link you were sent, including the part after #token=.")}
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
            title={t("This link no longer works")}
            description={info.error.message}
            action={
              <ButtonLink to="/auth/sign-in" search={{}}>
                {t("Go to sign in")}
              </ButtonLink>
            }
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not read this link")}
            error={info.error}
            onRetry={() => void info.refetch()}
            headingLevel={1}
          />
        )}
      </AuthFrame>
    );
  }
  return (
    <ChoosePassword
      key={token}
      token={token}
      kind={info.data.kind}
      name={info.data.name}
      email={info.data.email}
      expiresAt={info.data.expiresAt}
      liveTokens={info.data.liveTokens}
    />
  );
}

function ChoosePassword({
  token,
  kind,
  name,
  email,
  expiresAt,
  liveTokens,
}: {
  token: string;
  kind: "invitation" | "password-reset";
  name: string;
  email: string;
  expiresAt: string;
  liveTokens: number;
}) {
  const session = useSession();
  const [password, setPassword] = useState("");
  const [revokeTokens, setRevokeTokens] = useState(true);
  const [tried, setTried] = useState(false);

  const complete = useSubmit();
  // The page starts clean at home, in place of the used link and its token. A new password is
  // said, with what it did elsewhere, as it was sent; an accepted invitation is the home page
  // itself.
  const signedIn = (me: Me, revoked: boolean) =>
    void session.signedIn(
      me,
      "/",
      kind === "invitation"
        ? undefined
        : {
            tone: "success",
            title: t("Password changed"),
            description:
              revoked && liveTokens > 0
                ? t("You were signed out everywhere else, and your tokens were revoked.")
                : t("You were signed out everywhere else."),
          },
    );

  const server =
    isNoviError(complete.error) && complete.error.code === "invalid-request"
      ? serverFieldErrors(complete.error.details, "body")
      : {};
  const passwordError =
    tried && password.length < 8 ? t("A password needs at least 8 characters.") : server.password;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (complete.busy) return;
    setTried(true);
    if (password.length < 8) return;
    const sent = { password, revokeTokens };
    void complete.run(() => call(authRoutes.completeLink, { body: { token, ...sent } }), {
      done: (me) => signedIn(me, sent.revokeTokens),
    });
    // The field's until it is sent: refused, it is typed again.
    setPassword("");
    setTried(false);
  };

  return (
    <AuthFrame foot={t("This link works until {time}.", { time: formatDateTime(expiresAt) })}>
      <div className="auth__head">
        <h1 className="auth__title">
          {kind === "invitation" ? t("Welcome, {name}", { name }) : t("Choose a new password")}
        </h1>
        <p className="auth__lead">
          {kind === "invitation"
            ? tRich("Choose a password for {email}.", { email: <strong>{email}</strong> })
            : tRich("For {email}. Your other sessions end when you save it.", {
                email: <strong>{email}</strong>,
              })}
        </p>
      </div>
      <form className="auth__form" onSubmit={submit} noValidate>
        <Field label={t("New password")} error={passwordError} help={t("At least 8 characters.")}>
          <PasswordField
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoFocus
          />
        </Field>
        <RevokeTokensChoice
          count={liveTokens}
          checked={revokeTokens}
          onCheckedChange={setRevokeTokens}
        />
        {/* The email, for password managers to file the new password under. */}
        <input type="email" autoComplete="username" value={email} readOnly hidden />
        {complete.error && !passwordError ? (
          <AuthAlert>{errorMessage(complete.error)}</AuthAlert>
        ) : null}
        <Button type="submit" variant="primary" className="auth__submit" loading={complete.busy}>
          {kind === "invitation" ? t("Set password and sign in") : t("Save password and sign in")}
        </Button>
      </form>
    </AuthFrame>
  );
}
