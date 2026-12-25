import { authRoutes, type Me, type SignInMethod } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { LogIn } from "lucide-react";
import { useState } from "react";
import { authStatusQuery, call } from "../../api/index.ts";
import { useKeptWork } from "../../app/keep.ts";
import { useSubmit } from "../../app/saving.tsx";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { Button, errorMessage, Loading, Notice, SkeletonText } from "../../ui/index.ts";
import { tryAgainIn, useWait } from "../../ui/rateLimit.ts";
import { AuthAlert, AuthFrame } from "./AuthLayout.tsx";
import { arrivalError } from "./arrival.ts";
import { CredentialsForm } from "./CredentialsForm.tsx";
import { failureWords } from "./failures.ts";
import { useSession } from "./session.ts";
import { useStartProvider } from "./startProvider.ts";

const route = getRouteApi("/auth/sign-in");

/** Whether a method is Novi's own email and password: the one that names no prompt of its own. */
const isOwn = ({ shape, prompt }: SignInMethod) => shape === "credentials" && prompt === undefined;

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
 *
 * Whatever the way, the page has one sign-in on its way at a time. Choosing
 * another way, or leaving the page, ends it: its request is stopped, and
 * nothing it is answered changes the page.
 */
export function SignInPage() {
  useDocumentTitle(t("Sign in"));
  const { next, failed, provider: failedProvider } = route.useSearch();
  const navigate = route.useNavigate();
  const queryClient = useQueryClient();
  const session = useSession();
  const status = useQuery({ ...authStatusQuery(), staleTime: 60_000 });
  const keep = useKeptWork();
  // Read once: whose work the tab keeps changes only when someone signs in, which leaves this page.
  const [waiting] = useState(() => keep.waiting());
  /** The provider whose form was asked for, in place of the other ways. */
  const [chosen, setChosen] = useState<string | null>(null);
  /** The one sign-in on its way, or the last there was, and the way it is by: a method's id. */
  const submit = useSubmit();
  const [way, setWay] = useState<string | null>(null);
  const start = useStartProvider(submit, next);
  const working = submit.busy || start.leaving !== null;

  /** Begins a sign-in by a method, unless one is on its way; says whether it did. */
  const begin = (id: string, sign: () => void): boolean => {
    if (working) return false;
    setWay(id);
    // A failure the address names is the answer to the last attempt: one started since replaces it.
    if (failed !== undefined) void navigate({ search: { next }, replace: true });
    sign();
    return true;
  };
  /** Signs in by a request that is answered with who the person is. */
  const signIn = (id: string, ask: (signal: AbortSignal) => Promise<Me>) =>
    begin(
      id,
      () =>
        void submit.run((attempt) => ask(attempt.signal), {
          done: (me) => void session.signedIn(me, session.whereAfterSignIn(me, next)),
        }),
    );

  const methods = status.data?.methods ?? [];
  const own = methods.find(isOwn);
  const forms = methods.filter((method): method is FormMethod => method.prompt !== undefined);
  // The one form there is needs no button to open it.
  const only = !own && forms.length === 1 ? forms[0] : undefined;
  const form = forms.find((method) => method.id === chosen) ?? only;
  const buttons = methods.filter((method) => method !== only && method !== own);
  const siteName = status.data?.siteName ?? "Novi";
  const nameOf = (id: string | undefined) => methods.find((method) => method.id === id)?.name;
  // Why going on by itself signed no one in, until something else was tried.
  const notArrived = way === null && status.data ? arrivalError(queryClient, status.data) : null;
  const goingBy = submit.busy ? way : null;
  const errorBy = (id: string) => (way === id ? submit.error : null);
  /** The error of a way that has no form here to say it in. */
  const buttonError = way !== form?.id && way !== own?.id ? submit.error : null;

  const choose = ({ id, shape }: SignInMethod) => {
    if (shape === "redirect") begin(id, () => start.go(id));
    else if (shape === "per-request") {
      signIn(id, (signal) =>
        call(authRoutes.continueThrough, { params: { id }, body: { asked: true } }, { signal }),
      );
    } else {
      begin(id, () => {
        // What was said of another way is not this form's.
        submit.end();
        setChosen(id);
      });
    }
  };
  /** Ends what was on its way, and what was said of it, with the form it was typed in. */
  const anotherWay = () => {
    submit.end();
    setChosen(null);
  };

  return (
    <AuthFrame
      foot={
        own && chosen === null ? t("Forgot your password? Ask an administrator.") : undefined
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
      ) : notArrived ? (
        <AuthAlert>{errorMessage(notArrived)}</AuthAlert>
      ) : null}

      {chosen === null && buttons.length > 0 ? (
        <div className="auth__providers">
          {buttons.map((method) => (
            <Button
              key={method.id}
              icon={<LogIn />}
              loading={start.leaving === method.id || goingBy === method.id}
              disabled={working && way !== method.id}
              onClick={() => choose(method)}
            >
              {t("Continue with {name}", { name: method.name })}
            </Button>
          ))}
          {buttonError ? <StartError error={buttonError} /> : null}
          {own || only ? <p className="auth__or">{t("or")}</p> : null}
        </div>
      ) : null}

      {form ? (
        <CredentialsForm
          key={form.id}
          name={{
            label: form.prompt.name,
            missing: t("{label} is needed.", { label: form.prompt.name }),
          }}
          busy={goingBy === form.id}
          error={errorBy(form.id)}
          onSend={(typed) =>
            signIn(form.id, (signal) =>
              call(authRoutes.signInThrough, { params: { id: form.id }, body: typed }, { signal }),
            )
          }
          beside={
            chosen !== null ? (
              <Button variant="quiet" onClick={anotherWay}>
                {t("Sign in another way")}
              </Button>
            ) : undefined
          }
        />
      ) : own ? (
        <CredentialsForm
          key={own.id}
          name={{ label: t("Email"), missing: t("Enter your email address."), email: true }}
          busy={goingBy === own.id}
          error={errorBy(own.id)}
          onSend={({ name, password }) =>
            signIn(own.id, (signal) =>
              call(authRoutes.signIn, { body: { email: name, password } }, { signal }),
            )
          }
        />
      ) : status.isPending ? (
        <Loading>
          <SkeletonText lines={4} />
        </Loading>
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
