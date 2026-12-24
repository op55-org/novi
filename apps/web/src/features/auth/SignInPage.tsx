import { authRoutes, type Me, type SignInMethod } from "@novi/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { LogIn } from "lucide-react";
import { useState } from "react";
import { authStatusQuery, call } from "../../api/index.ts";
import { useKeptWork } from "../../app/keep.ts";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { Button, errorMessage, Notice } from "../../ui/index.ts";
import { tryAgainIn, useWait } from "../../ui/rateLimit.ts";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { CredentialsForm } from "./CredentialsForm.tsx";
import { failureWords } from "./failures.ts";
import { useSession } from "./session.ts";
import { useStartProvider } from "./startProvider.ts";

const route = getRouteApi("/auth/sign-in");

/** A provider that has people sign in on this page, with what it calls their name. */
type FormMethod = SignInMethod & { prompt: { name: string } };

/**
 * Email and password, and the providers the server lists, each by its
 * shape: one that redirects is gone to; one that has people sign in here
 * opens its own form in place, or shows it at once where it is the only
 * form there is; and one that already knows who a request is from is gone
 * on with. Reached because the person's session ended, the page says so,
 * and whether their unsaved work waits for them; a sign-in through a
 * provider that did not sign them in comes back here, and the page says
 * why.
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
  /** The provider whose form was asked for, in place of the other ways. */
  const [chosen, setChosen] = useState<string | null>(null);
  /** Whether anything was tried since the page came: what it came with is then out of date. */
  const [attempted, setAttempted] = useState(false);

  // A failure the address names is the answer to the last attempt: one started since replaces it.
  const trying = () => {
    setAttempted(true);
    if (failed !== undefined) void navigate({ search: { next }, replace: true });
  };
  const signedIn = (me: Me) => void session.signedIn(me, session.whereAfterSignIn(me, next));

  const start = useStartProvider(next);
  const goOn = useMutation({
    mutationFn: (id: string) => call(authRoutes.continueThrough, { params: { id } }),
    onSuccess: signedIn,
  });

  const methods = status.data?.methods ?? [];
  const passwords = methods.some((method) => method.shape === "credentials" && !method.prompt);
  const forms = methods.filter((method): method is FormMethod => method.prompt !== undefined);
  // The one form there is needs no button to open it.
  const only = !passwords && forms.length === 1 ? forms[0] : undefined;
  const form = forms.find((method) => method.id === chosen) ?? only;
  const buttons = methods.filter(
    (method) => method !== only && (method.shape !== "credentials" || method.prompt !== undefined),
  );
  const siteName = status.data?.siteName ?? "Novi";
  const nameOf = (id: string | undefined) => methods.find((method) => method.id === id)?.name;
  const refused = attempted ? undefined : status.data?.refused;

  const choose = (method: SignInMethod) => {
    trying();
    if (method.shape === "redirect") start.go(method.id);
    else if (method.shape === "credentials") setChosen(method.id);
    else if (!goOn.isPending) goOn.mutate(method.id);
  };

  return (
    <AuthFrame
      foot={
        passwords && chosen === null ? t("Forgot your password? Ask an administrator.") : undefined
      }
    >
      <div className="auth__head">
        <h1 className="auth__title">
          {chosen !== null && form
            ? t("Sign in with {name}", { name: form.name })
            : t("Sign in to {site}", { site: siteName })}
        </h1>
      </div>

      {waiting ? (
        <Notice role="status">
          {waiting.work
            ? `${t("Your session ended. Sign in to go on.")} ${t("Your unsaved changes are kept.")}`
            : t("Your session ended. Sign in to go on.")}
        </Notice>
      ) : null}

      {failed !== undefined ? (
        <AuthAlert>{failureWords(failed, nameOf(failedProvider))}</AuthAlert>
      ) : refused ? (
        <AuthAlert>{failureWords(refused.failure, nameOf(refused.provider))}</AuthAlert>
      ) : null}

      {chosen === null && buttons.length > 0 ? (
        <div className="auth__providers">
          {buttons.map((method) => (
            <Button
              key={method.id}
              icon={<LogIn />}
              loading={
                start.going === method.id || (goOn.isPending && goOn.variables === method.id)
              }
              onClick={() => choose(method)}
            >
              {t("Continue with {name}", { name: method.name })}
            </Button>
          ))}
          {start.error ? <StartError error={start.error} /> : null}
          {goOn.error ? <StartError error={goOn.error} /> : null}
          {passwords || only ? <p className="auth__or">{t("or")}</p> : null}
        </div>
      ) : null}

      {form ? (
        <CredentialsForm
          key={form.id}
          name={{
            label: form.prompt.name,
            missing: t("{label} is needed.", { label: form.prompt.name }),
          }}
          send={(typed) =>
            call(authRoutes.signInThrough, { params: { id: form.id }, body: typed })
          }
          onTry={trying}
          onSignedIn={signedIn}
          beside={
            chosen !== null ? (
              <Button variant="quiet" onClick={() => setChosen(null)}>
                {t("Sign in another way")}
              </Button>
            ) : undefined
          }
        />
      ) : passwords || status.isPending ? (
        <CredentialsForm
          key="password"
          name={{ label: t("Email"), missing: t("Enter your email address."), email: true }}
          send={({ name, password }) =>
            call(authRoutes.signIn, { body: { email: name, password } })
          }
          onTry={trying}
          onSignedIn={signedIn}
        />
      ) : buttons.length === 0 ? (
        <AuthAlert>
          {t("No way to sign in is set up here. Ask the person who runs Novi.")}
        </AuthAlert>
      ) : null}
    </AuthFrame>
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
