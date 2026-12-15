import "./States.css";
import { isNoviError } from "@novi/core";
import { ChevronRight, RotateCw } from "lucide-react";
import { type ReactNode, useState } from "react";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";
import { IconButton } from "./IconButton.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./Popover.tsx";

interface StateLayoutProps {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** `page` fills a page; `compact` sits in a card or a panel. */
  size?: "page" | "compact";
  align?: "start" | "center";
  /**
   * The title's heading level, to fit the page's outline. At level 1 the
   * state is the page and its title is the page's; below, it is a heading.
   */
  headingLevel?: 1 | 2 | 3;
  className?: string;
  children?: ReactNode;
  role?: "alert" | "status";
}

/**
 * A state's words: its title, a line under it where one is needed, and its
 * actions. No icon: the title says what is here, or is not (docs/design.md,
 * "Icons name actions").
 */
function StateLayout({
  title,
  description,
  actions,
  size = "page",
  align = "start",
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
      data-level={headingLevel}
      role={role}
    >
      <Heading className="ui-state__title">{title}</Heading>
      {description ? <p className="ui-state__description">{description}</p> : null}
      {actions ? <div className="ui-state__actions">{actions}</div> : null}
      {children}
    </div>
  );
}

export interface EmptyStateProps {
  /** What would be here, in one line: "No dashboards yet". */
  title: ReactNode;
  /**
   * A second line, only where the title cannot say it alone: who can give
   * access, why a link cannot open. Never how the product works.
   */
  description?: ReactNode;
  /** The action that fills it; one primary button. */
  action?: ReactNode;
  size?: "page" | "compact";
  align?: "start" | "center";
  headingLevel?: 1 | 2 | 3;
  className?: string;
}

/** What would be here, in one line, and the one action that creates it. */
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
  /** A public page omits the disclosure and its contents. */
  hideDetails?: boolean | undefined;
  /** Tries again. Leave it out when trying again cannot help. */
  onRetry?: () => void;
  retrying?: boolean;
  /**
   * `small` fits a box too small for the rest (a small dashboard card): the
   * title and Retry on one line, and why behind "Why?".
   */
  size?: "page" | "compact" | "small";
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
  hideDetails,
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
  if (size === "small") {
    const Heading = `h${headingLevel ?? 2}` as const;
    return (
      <div
        className={cx("ui-state", className)}
        data-size="small"
        data-align={align ?? "start"}
        role="alert"
      >
        <Heading className="ui-state__title">{title}</Heading>
        <div className="ui-state__actions">
          {onRetry ? (
            <IconButton
              size="compact"
              label={t("Retry")}
              icon={<RotateCw />}
              loading={retrying}
              onClick={onRetry}
            />
          ) : null}
          {actions}
          <Popover>
            <PopoverTrigger asChild>
              <Button size="compact" variant="quiet">
                {t("Why?")}
              </Button>
            </PopoverTrigger>
            <PopoverContent aria-label={t("Why")} className="ui-state__why">
              <p>{description ?? errorMessage(error)}</p>
              {hideDetails ? null : <ErrorDetails error={error} />}
            </PopoverContent>
          </Popover>
        </div>
      </div>
    );
  }
  return (
    <StateLayout
      title={title}
      description={description ?? errorMessage(error)}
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
      {hideDetails ? null : <ErrorDetails error={error} />}
    </StateLayout>
  );
}

/**
 * A list, or the part of one, that could not be read: what failed in a line,
 * and Retry, which shows it is working while the list is read again. Every
 * list that can fail to load says so with this, in place of its items.
 */
export function ListFailure({
  children,
  onRetry,
  retrying,
  className,
}: {
  /** What could not be read: "Collections could not be loaded." */
  children: ReactNode;
  onRetry: () => void;
  retrying?: boolean;
  className?: string;
}) {
  return (
    <div className={cx("ui-list-failure", className)} role="alert">
      <span>{children}</span>{" "}
      <Button size="compact" variant="quiet" loading={retrying} onClick={onRetry}>
        {t("Retry")}
      </Button>
    </div>
  );
}

/** "Show details": an error's code and details, closed until asked for. */
function ErrorDetails({ error }: { error: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="ui-state__details" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <ChevronRight aria-hidden />
        {open ? t("Hide details") : t("Show details")}
      </summary>
      <pre>{technicalDetail(error)}</pre>
    </details>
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
      title={t("You don't have access to {what}", { what })}
      description={who ?? t("An administrator can give you access.")}
      actions={action}
      size={size}
      align={align}
      headingLevel={headingLevel}
    />
  );
}
