import { isNoviError, type Question, questionRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { apiQuery } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";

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
 * Reads a saved question, as the page's metadata will (the same cache), so
 * an edit that makes the question read it is checked against its columns.
 */
export function useReadQuestion(): (id: string) => Promise<Question> {
  const queryClient = useQueryClient();
  return useCallback(
    (id: string) => queryClient.fetchQuery(apiQuery(questionRoutes.get, { params: { id } })),
    [queryClient],
  );
}

/** A refusal or missing choice has no retry until the list offers it again. */
export function sourceFailure(error: unknown, name: string): string {
  return isNoviError(error) && (error.code === "forbidden" || error.code === "not-found")
    ? error.message
    : t("Novi could not read “{name}”. Try again.", { name });
}
