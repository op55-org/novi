import type { ReactNode } from "react";
import { t } from "../../i18n/index.ts";
import { ErrorState, errorMessage } from "../../ui/index.ts";
import { useSignedIn } from "./signedIn.tsx";

export interface FailureProps {
  /** What failed. */
  title: string;
  /** What to do about it. A visitor reads it whatever failed. */
  advice: string;
  /** What was thrown: its details are for whoever is signed in. */
  error: unknown;
  /** Says the error's own message to whoever is signed in, in place of the advice. */
  ownMessage?: boolean;
  /**
   * The room it has: `compact` as in a card, `small` on a line with why
   * behind "Why?", and `line` for a part beside others: words alone, and
   * nothing to press.
   */
  size?: "compact" | "small" | "line";
  onRetry?: (() => void) | undefined;
}

/**
 * A visualization that failed, in the drawing's place, whatever failed: its
 * run, loading what draws it, or the drawing. The one place under a
 * visualization that shows an error, so the one that keeps what was thrown
 * from whoever is not known to be signed in (`SignedInProvider`).
 */
export function Failure({
  title,
  advice,
  error,
  ownMessage = false,
  size = "compact",
  onRetry,
}: FailureProps): ReactNode {
  const signedIn = useSignedIn();
  const own = ownMessage && signedIn;
  if (size === "line") {
    return (
      <p className="viz-state__line">
        {own ? t("{title}: {reason}", { title, reason: errorMessage(error) }) : title}
      </p>
    );
  }
  return (
    <div className="viz-state">
      <ErrorState
        size={size}
        align={size === "small" ? "center" : undefined}
        title={title}
        description={own ? undefined : advice}
        hideDetails={!signedIn}
        error={signedIn ? error : undefined}
        onRetry={onRetry}
      />
    </div>
  );
}
