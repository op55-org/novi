import { isNoviError } from "@novi/core";
import { useEffect, useState } from "react";
import { t } from "../../i18n/index.ts";

/** How long the server said to wait, in seconds, if it refused for too many attempts. */
export function retryAfterSeconds(error: unknown): number | null {
  if (!isNoviError(error) || error.code !== "rate-limited") return null;
  const seconds = error.details?.retryAfterSeconds;
  return typeof seconds === "number" && seconds > 0 ? seconds : null;
}

/**
 * The seconds left before trying again is allowed, counting down from when
 * the error arrived; null when there is nothing to wait for.
 */
export function useWait(error: unknown): number | null {
  const seconds = retryAfterSeconds(error);
  const [left, setLeft] = useState<number | null>(seconds);
  useEffect(() => {
    if (seconds === null) {
      setLeft(null);
      return;
    }
    const until = Date.now() + seconds * 1000;
    setLeft(seconds);
    const timer = window.setInterval(() => {
      const remaining = Math.ceil((until - Date.now()) / 1000);
      setLeft(remaining > 0 ? remaining : null);
      if (remaining <= 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [seconds]);
  return left;
}

/** "Try again in 3 minutes." or "Try again in 40 seconds." */
export function tryAgainIn(seconds: number): string {
  return seconds >= 90
    ? t("Try again in {count} minutes.", { count: Math.ceil(seconds / 60) })
    : t("Try again in {count} seconds.", { count: seconds });
}
