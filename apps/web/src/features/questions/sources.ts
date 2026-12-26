import { isNoviError, type NoviError } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { t } from "../../i18n/index.ts";
import { fetchQuestions } from "./metadata.ts";

/**
 * Saved questions as data beside tables: the ones a person may build on,
 * as the server lists them for each data source, and a question's columns
 * read before an edit names it, so the edit is checked against them.
 */

/** `value`, once it has stopped changing for `delay` milliseconds. */
export function useSettled<T>(value: T, delay = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/**
 * Reads a saved question and those it is built on, as the page's metadata
 * will (the same cache), so an edit that makes the question read it is
 * checked against its columns, and against the engine it runs on.
 */
export function useReadQuestion(): (id: string) => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(
    async (id: string) => {
      await fetchQuestions(queryClient, [id]);
    },
    [queryClient],
  );
}

/** Whether a choice is refused or missing: it has no retry until the list offers it again. */
export function isWithheld(error: unknown): error is NoviError {
  return isNoviError(error) && (error.code === "forbidden" || error.code === "not-found");
}

/** Why a choice could not be read. */
export function sourceFailure(error: unknown, name: string): string {
  return isWithheld(error)
    ? error.message
    : t("Novi could not read “{name}”. Try again.", { name });
}
