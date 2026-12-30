import "./connect.css";
import {
  type AccessToken,
  type AgentScope,
  CONNECT_PATH,
  type ConnectQuestion,
  connectRoutes,
  isNoviError,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { call, useMe } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { Button, DialogError, ErrorState, Loading, SkeletonText } from "../../ui/index.ts";
import {
  AgentChoicesFields,
  choicesKept,
  choicesMade,
  firstChoices,
  LimitFields,
  ProofFields,
  ScopeFields,
  SignInAgainForm,
  sentChoices,
  useProof,
  useSignInAgain,
} from "../account/choices.tsx";
import { abilitiesOf, limitsOf } from "../account/Tokens.tsx";
import { AuthFrame } from "../auth/AuthLayout.tsx";
import { goAway } from "../auth/away.ts";
import { ALLOW_WAIT_MS, useSettled } from "./settled.ts";

/**
 * Where a person answers an app that asks to connect: which app, where the
 * answer goes, what it may do, Allow or Decline. The app's words are text,
 * and its addresses are shown and never followed but by the person's own
 * answer. The page is asked for with the app's request in its address,
 * which it hands to the server whole; whoever is not signed in signs in
 * first and comes back to the same request. An app they connected already
 * has one connection, which Allow replaces: the page begins with what it
 * asks for beyond that, not chosen, and starts from what it has.
 */
export function ConnectPage() {
  const { request }: { request?: string | undefined } = useSearch({ strict: false });
  const asked = useQuery({
    queryKey: ["connect", request],
    queryFn: ({ signal }) =>
      call(connectRoutes.read, { body: { request: request ?? "" } }, { signal }),
    enabled: request !== undefined,
    // One question, answered once: read when the page is opened, and again only when asked to.
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const me = useMe();
  return (
    <AuthFrame foot={t("Signed in as {email}.", { email: me.user.email })}>
      {request === undefined ? (
        <Refusal
          message={t(
            "This link is not complete, so Novi cannot tell which app it is from. Start again from the app.",
          )}
        />
      ) : asked.isPending ? (
        <Loading label={t("Loading the app’s request")}>
          <SkeletonText lines={5} />
        </Loading>
      ) : asked.isError ? (
        isNoviError(asked.error) && asked.error.status < 500 ? (
          <Refusal message={asked.error.message} />
        ) : (
          <ErrorState
            size="compact"
            align="start"
            title={t("Novi could not read the app’s request")}
            error={asked.error}
            onRetry={() => void asked.refetch()}
            retrying={asked.isRefetching}
            headingLevel={1}
          />
        )
      ) : asked.data.state === "refused" ? (
        <Returned refused={asked.data} />
      ) : (
        <Question
          // Read again, it is another question: what was chosen for the last one is not kept.
          key={asked.data.ticket}
          asked={asked.data}
          back={`${CONNECT_PATH}?request=${request}`}
          onReload={() => void asked.refetch()}
          reloading={asked.isRefetching}
        />
      )}
    </AuthFrame>
  );
}

/** A request nothing can be sent back for: said here and nowhere else. */
function Refusal({ message }: { message: string }) {
  return (
    <div className="auth__head" role="alert">
      <h1 className="auth__title">{t("This app cannot connect")}</h1>
      <p className="auth__lead">{message}</p>
    </div>
  );
}

/** A request of a known app that cannot be answered: what is wrong, and the way back to the app. */
function Returned({ refused }: { refused: Extract<ConnectQuestion, { state: "refused" }> }) {
  const [stuck, setStuck] = useState(false);
  return (
    <>
      <div className="auth__head" role="alert">
        <h1 className="auth__title">{t("“{name}” cannot connect", { name: refused.app })}</h1>
        <p className="auth__lead">{refused.message}</p>
      </div>
      <dl className="connect__facts">
        <SendTo sendTo={refused.sendTo} />
      </dl>
      <DialogError error={stuck ? nowhere() : null} />
      <Button className="auth__submit" onClick={() => setStuck(!goAway(refused.location))}>
        {t("Return to the app")}
      </Button>
    </>
  );
}

const nowhere = () => new Error(t("The app gave an address your browser cannot open."));

/** Where the answer goes: the host first and apart, then the whole address. */
function SendTo({ sendTo }: { sendTo: ConnectQuestion["sendTo"] }) {
  return (
    <>
      <dt>{t("Sends you back to")}</dt>
      <dd>
        <strong className="connect__host">
          {sendTo.thisComputer ? t("This computer") : sendTo.host}
        </strong>
        <span className="connect__address">{sendTo.address}</span>
      </dd>
    </>
  );
}

function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
}

/** What the app has already, and what of it ends whatever is chosen here, as it is no longer asked for. */
function HasNow({ connected, lost }: { connected: AccessToken; lost: AgentScope[] }) {
  const me = useMe();
  return (
    <>
      <dt>{t("It has now")}</dt>
      <dd>{[...abilitiesOf(connected.scopes), ...limitsOf(connected, me)].join(" · ")}</dd>
      {lost.length > 0 ? (
        <>
          <dt>{t("It will lose")}</dt>
          <dd>{abilitiesOf(lost).join(" · ")}</dd>
        </>
      ) : null}
    </>
  );
}

/** How long the app stays connected, and what that takes the place of. */
function lasting(days: number, again: boolean): string {
  if (again) {
    return days === 1
      ? t("It stays connected for a day, in place of the connection it has now.")
      : t("It stays connected for {count} days, in place of the connection it has now.", {
          count: days,
        });
  }
  return days === 1
    ? t("It stays connected for a day.")
    : t("It stays connected for {count} days.", { count: days });
}

function Question({
  asked,
  back,
  onReload,
  reloading,
}: {
  asked: Extract<ConnectQuestion, { state: "ask" }>;
  back: string;
  onReload: () => void;
  reloading: boolean;
}) {
  const { app, sendTo, policy, connected } = asked;
  const has = (scope: AgentScope) => connected?.scopes.includes(scope) ?? false;
  /** What a connected app asks for beyond what it has. */
  const more = connected === null ? [] : asked.scopes.filter((scope) => !has(scope));
  const answer = useSubmit();
  const proof = useProof(answer.error);
  const [choices, setChoices] = useState(() =>
    connected === null ? firstChoices(policy) : choicesKept(policy, connected, asked.scopes),
  );
  const [tried, setTried] = useState(false);
  // The question was put to the session before: signed in again, it is asked anew.
  const again = useSignInAgain(back, onReload);
  /** The answer on its way, or given: its button works on until the browser has left. */
  const [given, setGiven] = useState<"allow" | "decline" | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    // Back from the app by the browser's history: the page is as it was left, and can say so.
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const busy = answer.busy || leaving;
  const { settled, isSettled } = useSettled(ALLOW_WAIT_MS);

  const send = (which: "allow" | "decline") => {
    if (busy) return;
    setGiven(which);
    setStuck(false);
    const allow = which === "allow" ? { ...sentChoices(choices), ...proof.sent } : null;
    void answer.run(
      ({ signal }) =>
        call(connectRoutes.answer, { body: { ticket: asked.ticket, allow } }, { signal }),
      {
        done: ({ location }) => {
          if (goAway(location)) setLeaving(true);
          else setStuck(true);
        },
      },
    );
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isSettled()) return;
    setTried(true);
    if (!choicesMade(choices) || proof.missing) return;
    send("allow");
    // The field's until it is sent: refused, it is typed again.
    proof.setPassword("");
    setTried(false);
  };

  const outOfDate = isNoviError(answer.error) && answer.error.code === "conflict";
  const reading = t(
    "It can read the questions, dashboards, and collections you can see, and the names of data sources and their tables. What it reads leaves Novi.",
  );
  if (again.asking !== null) {
    return (
      <>
        <div className="auth__head">
          <h1 className="auth__title">{t("Sign in with {name}", { name: again.asking.name })}</h1>
        </div>
        <SignInAgainForm again={again} />
      </>
    );
  }
  return (
    <>
      <div className="auth__head">
        <h1 className="auth__title">
          {connected === null
            ? t("Let an app use Novi as you?")
            : more.length > 0
              ? t("Let a connected app do more?")
              : t("Connect this app again?")}
        </h1>
        {connected === null ? <p className="auth__lead">{reading}</p> : null}
      </div>
      <ScopeFields
        legend={t("It now asks to")}
        choices={choices}
        onChange={setChoices}
        offered={more}
      />
      <dl className="connect__facts">
        <dt>{app.kind === "registered" ? t("Registered here as") : t("It calls itself")}</dt>
        <dd>
          <strong>{app.name}</strong>
        </dd>
        {app.address === null ? null : (
          <>
            <dt>{t("From")}</dt>
            <dd>
              <strong className="connect__host">{hostOf(app.address)}</strong>
            </dd>
          </>
        )}
        <SendTo sendTo={sendTo} />
        {connected === null ? null : (
          <HasNow
            connected={connected}
            lost={connected.scopes.filter((scope) => !asked.scopes.includes(scope))}
          />
        )}
      </dl>
      {connected === null ? null : <p className="connect__note">{reading}</p>}
      {sendTo.thisComputer ? (
        <p className="connect__note">
          {t(
            "Any program on this computer could be asking. Allow it only if you just started this.",
          )}
        </p>
      ) : null}
      <form className="auth__form" onSubmit={submit} noValidate>
        {connected === null ? (
          <AgentChoicesFields
            choices={choices}
            onChange={setChoices}
            policy={policy}
            offered={asked.scopes}
            tried={tried}
          />
        ) : (
          <>
            <ScopeFields
              legend={t("It may go on to")}
              choices={choices}
              onChange={setChoices}
              offered={asked.scopes.filter(has)}
            />
            <LimitFields choices={choices} onChange={setChoices} policy={policy} tried={tried} />
          </>
        )}
        <ProofFields proof={proof} error={answer.error} tried={tried} again={again} />
        <p className="connect__note">{lasting(choices.days, connected !== null)}</p>
        <DialogError error={stuck ? nowhere() : proof.refused ? null : answer.error} />
        <div className="connect__answers">
          <Button
            type="submit"
            variant="primary"
            // Not `disabled`, which would take the focus of whoever returns to the window on it.
            aria-disabled={!settled || undefined}
            loading={busy && given === "allow"}
            disabled={busy && given !== "allow"}
          >
            {t("Allow")}
          </Button>
          <Button
            loading={busy && given === "decline"}
            disabled={busy && given !== "decline"}
            onClick={() => send("decline")}
          >
            {t("Decline")}
          </Button>
          {outOfDate ? (
            <Button loading={reloading} onClick={onReload}>
              {t("Reload")}
            </Button>
          ) : null}
        </div>
      </form>
    </>
  );
}
