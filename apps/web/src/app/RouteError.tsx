import "./RouteError.css";
import { useQueryClient, useQueryErrorResetBoundary } from "@tanstack/react-query";
import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { isUnreachable } from "../api/index.ts";
import { t } from "../i18n/index.ts";
import { ErrorState, Logo } from "../ui/index.ts";

/** Tries again: forgets the failed queries and runs the route's loading again. */
function useRetry(reset: () => void) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const boundary = useQueryErrorResetBoundary();
  const [retrying, setRetrying] = useState(false);
  useEffect(() => boundary.reset(), [boundary]);
  const retry = () => {
    setRetrying(true);
    void queryClient
      .resetQueries({ predicate: (query) => query.state.status === "error" })
      .then(() => router.invalidate())
      .finally(() => {
        setRetrying(false);
        reset();
      });
  };
  return { retry, retrying };
}

/** Says why Novi's server could not be reached, under a title that says it could not. */
function unreachableDescription(): string {
  return t(
    "Check your connection, then try again. If the connection is fine, the server may be starting or stopped.",
  );
}

/**
 * Novi's server cannot be reached, so nothing else can be shown: who is
 * signed in is not known. Says so plainly, with Retry.
 */
export function ServerUnreachable({
  error,
  onRetry,
  retrying,
}: {
  error: unknown;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <main className="app-standalone">
      <div className="app-standalone__inner">
        <Logo />
        <ErrorState
          title={t("Novi's server is not reachable")}
          error={error}
          description={unreachableDescription()}
          onRetry={onRetry}
          retrying={retrying}
          align="center"
          headingLevel={1}
        />
        <p className="app-standalone__hint">
          {t("If this keeps happening, tell whoever runs Novi for your team.")}
          {import.meta.env.DEV ? (
            <>
              {" "}
              {t("In development, start the server with")} <code>pnpm dev</code>.
            </>
          ) : null}
        </p>
      </div>
    </main>
  );
}

/** An error before the app could be drawn: while finding out who is signed in. */
export function RootError({ error, reset }: ErrorComponentProps) {
  const { retry, retrying } = useRetry(reset);
  if (isUnreachable(error))
    return <ServerUnreachable error={error} onRetry={retry} retrying={retrying} />;
  return (
    <main className="app-standalone">
      <div className="app-standalone__inner">
        <Logo />
        <ErrorState
          title={t("Novi could not open this page")}
          error={error}
          onRetry={retry}
          retrying={retrying}
          align="center"
          headingLevel={1}
        />
      </div>
    </main>
  );
}

/** An error while opening a page of the app: shown in the page, with the app around it. */
export function RouteError({ error, reset }: ErrorComponentProps) {
  const { retry, retrying } = useRetry(reset);
  return (
    <div className="app-page">
      <ErrorState
        title={
          isUnreachable(error)
            ? t("Novi's server is not reachable")
            : t("Novi could not open this page")
        }
        error={error}
        description={isUnreachable(error) ? unreachableDescription() : undefined}
        onRetry={retry}
        retrying={retrying}
        headingLevel={1}
      />
    </div>
  );
}
