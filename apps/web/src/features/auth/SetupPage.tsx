import { authRoutes, isNoviError } from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { CircleAlert, Clock, Link2Off, PartyPopper } from "lucide-react";
import { type FormEvent, useState } from "react";
import { authStatusQuery, call } from "../../api/index.ts";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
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
  TextField,
  useToast,
} from "../../ui/index.ts";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { linkToken } from "./next.ts";
import { tryAgainIn, useWait } from "./rateLimit.ts";
import { rememberSignIn } from "./session.ts";

/**
 * Setup: the first administrator, from the one-time link the server prints
 * at its first start (`/setup#token=...`).
 */
export function SetupPage() {
  useDocumentTitle(t("Set up Novi"));
  const status = useQuery({ ...authStatusQuery(), retry: false });
  const token = linkToken(useRouterState({ select: (state) => state.location.hash }));

  if (status.isPending) {
    return (
      <AuthFrame>
        <Loading label={t("Loading")}>
          <SkeletonText lines={4} />
        </Loading>
      </AuthFrame>
    );
  }
  if (status.isError) {
    return (
      <AuthFrame>
        <ErrorState
          title={t("Novi could not check whether it is set up")}
          error={status.error}
          onRetry={() => void status.refetch()}
          size="compact"
          headingLevel={1}
        />
      </AuthFrame>
    );
  }
  if (!status.data.setupRequired) {
    return (
      <AuthFrame>
        <EmptyState
          icon={<PartyPopper />}
          tone="mimosa"
          title={t("Novi is already set up")}
          description={t(
            "Someone has created the first administrator, so this link no longer works. Sign in with your account.",
          )}
          action={
            status.data.signedIn ? (
              <ButtonLink to="/" variant="primary">
                {t("Go to Home")}
              </ButtonLink>
            ) : (
              <ButtonLink to="/auth/sign-in" search={{}} variant="primary">
                {t("Sign in")}
              </ButtonLink>
            )
          }
          size="compact"
          headingLevel={1}
        />
      </AuthFrame>
    );
  }
  if (!token) {
    return (
      <AuthFrame>
        <EmptyState
          icon={<Link2Off />}
          title={t("Open the setup link")}
          description={t(
            "Novi is not set up yet. When its server first started, it printed a setup link that ends in #token=. Open that whole link to create the first administrator.",
          )}
          size="compact"
          headingLevel={1}
        />
      </AuthFrame>
    );
  }
  return <SetupForm token={token} />;
}

function SetupForm({ token }: { token: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [tried, setTried] = useState(false);

  const setup = useMutation({
    mutationFn: () =>
      call(authRoutes.setup, { body: { token, name: name.trim(), email: email.trim(), password } }),
    onSuccess: async (me) => {
      rememberSignIn(queryClient, me);
      // The link is used up; take it out of the address bar and history.
      window.history.replaceState(null, "", window.location.pathname);
      await navigate({ to: "/" });
      toast({
        tone: "success",
        title: t("Novi is set up"),
        description: t("You are its first administrator."),
      });
    },
  });
  const wait = useWait(setup.error);
  const server =
    isNoviError(setup.error) && setup.error.code === "invalid-request"
      ? serverFieldErrors(setup.error.details, "body")
      : {};

  const errors = {
    name: tried && name.trim() === "" ? t("Enter your name.") : server.name,
    email: tried && email.trim() === "" ? t("Enter your email address.") : server.email,
    password:
      tried && password.length < 8 ? t("A password needs at least 8 characters.") : server.password,
  };
  const fieldError = Object.values(errors).some(Boolean);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || email.trim() === "" || password.length < 8) return;
    setup.mutate();
  };

  return (
    <AuthFrame>
      <div className="auth__head">
        <h1 className="auth__title">{t("Set up Novi")}</h1>
        <p className="auth__lead">
          {t(
            "Create the first administrator. This link works once; after this, everyone signs in on the sign-in page.",
          )}
        </p>
      </div>
      <form className="auth__form" onSubmit={submit} noValidate>
        <Field label={t("Your name")} error={errors.name}>
          <TextField
            autoComplete="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoFocus
            maxLength={255}
          />
        </Field>
        <Field label={t("Email")} error={errors.email} help={t("You sign in with it.")}>
          <TextField
            type="email"
            inputMode="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Field
          label={t("Password")}
          error={errors.password}
          help={t("At least 8 characters. Length is what makes a password strong.")}
        >
          <PasswordField
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        {setup.error && wait !== null ? (
          <AuthAlert icon={<Clock aria-hidden />}>{tryAgainIn(wait)}</AuthAlert>
        ) : setup.error && !fieldError ? (
          <AuthAlert icon={<CircleAlert aria-hidden />}>{setup.error.message}</AuthAlert>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          className="auth__submit"
          loading={setup.isPending}
          disabled={wait !== null}
        >
          {t("Create administrator")}
        </Button>
      </form>
    </AuthFrame>
  );
}
