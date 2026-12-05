import "./States.css";
import { isNoviError } from "@novi/core";
import { ChevronRight, CircleAlert, Lock, RotateCw, ServerOff } from "lucide-react";
import { type ReactNode, useState } from "react";
import { isUnreachable } from "../api/client.ts";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";

interface StateLayoutProps {
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** `page` fills a page; `compact` sits in a card or a panel. */
  size?: "page" | "compact";
  align?: "start" | "center";
  tone?: "neutral" | "error" | "mimosa";
  /** The title's heading level, to fit the page's outline. */
  headingLevel?: 1 | 2 | 3;
  className?: string;
  children?: ReactNode;
  role?: "alert" | "status";
}

function StateLayout({
  icon,
  title,
  description,
  actions,
  size = "page",
  align = "start",
  tone = "neutral",
  headingLevel = 2,
  className,
  children,
  role,
}: StateLayoutProps) {
  const Heading = `h${headingLevel}` as const;
  return (
    <div
      className={cx("ui-state", className)}
      data-size={size}
      data-align={align}
      data-tone={tone}
      role={role}
    >
      <div className="ui-state__icon" aria-hidden>
        {icon}
      </div>
      <Heading className="ui-state__title">{title}</Heading>
      {description ? <p className="ui-state__description">{description}</p> : null}
      {actions ? <div className="ui-state__actions">{actions}</div> : null}
      {children}
    </div>
  );
}

export interface EmptyStateProps {
  icon: ReactNode;
  /** What would be here: "No dashboards yet". */
  title: ReactNode;
  /** An invitation: what to do to fill it. */
  description?: ReactNode;
  /** The action that fills it; one primary button. */
  action?: ReactNode;
  size?: "page" | "compact";
  align?: "start" | "center";
  tone?: "neutral" | "mimosa";
  headingLevel?: 1 | 2 | 3;
  className?: string;
}

/** What would be here, and the action that creates it. */
export function EmptyState({ action, ...rest }: EmptyStateProps) {
  return <StateLayout {...rest} actions={action} />;
}

export interface ErrorStateProps {
  /** What failed: "Novi could not load this collection". */
  title: ReactNode;
  /** The error; its message says why. */
  error: unknown;
  /** Says why in place of the error's message, when the title already says what the message would. */
  description?: ReactNode;
  /** Tries again. Leave it out when trying again cannot help. */
  onRetry?: () => void;
  retrying?: boolean;
  size?: "page" | "compact";
  align?: "start" | "center";
  headingLevel?: 1 | 2 | 3;
  /** More actions beside Retry. */
  actions?: ReactNode;
  className?: string;
}

/** The technical detail of an error, for "Show details". Never includes secrets: the server sends none. */
function technicalDetail(error: unknown): string {
  if (isNoviError(error)) {
    const lines = [`code: ${error.code}`, `status: ${error.status}`];
    if (error.details) lines.push(`details: ${JSON.stringify(error.details, null, 2)}`);
    return lines.join("\n");
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/** The message that says why something failed. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return t("Something went wrong that Novi did not expect. Try again.");
}

/**
 * What failed, why, and Retry. The error's code and details are behind
 * "Show details" for whoever needs them.
 */
export function ErrorState({
  title,
  error,
  description,
  onRetry,
  retrying,
  size,
  align,
  headingLevel,
  actions,
  className,
}: ErrorStateProps) {
  const [open, setOpen] = useState(false);
  return (
    <StateLayout
      icon={isUnreachable(error) ? <ServerOff /> : <CircleAlert />}
      title={title}
      description={description ?? errorMessage(error)}
      tone="error"
      size={size}
      align={align}
      headingLevel={headingLevel}
      className={className}
      role="alert"
      actions={
        onRetry || actions ? (
          <>
            {onRetry ? (
              <Button variant="secondary" icon={<RotateCw />} loading={retrying} onClick={onRetry}>
                {t("Retry")}
              </Button>
            ) : null}
            {actions}
          </>
        ) : undefined
      }
    >
      <details
        className="ui-state__details"
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary>
          <ChevronRight aria-hidden />
          {open ? t("Hide details") : t("Show details")}
        </summary>
        <pre>{technicalDetail(error)}</pre>
      </details>
    </StateLayout>
  );
}

export interface NoAccessProps {
  /** What is restricted, as a noun phrase: "this collection". */
  what: string;
  /** Who can grant access; administrators by default. */
  who?: ReactNode;
  action?: ReactNode;
  size?: "page" | "compact";
  align?: "start" | "center";
  headingLevel?: 1 | 2 | 3;
}

/** What is restricted, and who can grant access. */
export function NoAccess({ what, who, action, size, align, headingLevel }: NoAccessProps) {
  return (
    <StateLayout
      icon={<Lock />}
      title={t("You don't have access to {what}", { what })}
      description={
        who ??
        t(
          "An administrator can give one of your groups access. Ask them, and say what you need it for.",
        )
      }
      actions={action}
      size={size}
      align={align}
      headingLevel={headingLevel}
    />
  );
}
