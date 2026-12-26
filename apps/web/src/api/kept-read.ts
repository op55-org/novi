import { isNoviError } from "@novi/core";
import type { UseQueryResult } from "@tanstack/react-query";

/** Reading again what is on screen, after the latest reading of it failed. */
export interface ReadAgain {
  retrying: boolean;
  retry: () => void;
}

/** Why a page has nothing to show: refused, not there, or never read. */
export interface LostRead extends ReadAgain {
  state: "lost";
  unread?: undefined;
  why: "forbidden" | "not-found" | "failed";
  error: Error;
}

/** What a page does with the reading of the thing it shows (`keptRead`). */
export type KeptRead<T> =
  | { state: "pending"; unread?: undefined }
  | LostRead
  | {
      state: "shown";
      data: T;
      /** The latest reading failed. The page is given it (`Page`), which says so. */
      unread: ReadAgain | undefined;
    };

/**
 * The answer that takes what is on screen away: it is gone, or not the
 * person's to see. Any other failure says nothing of what was read before.
 */
export function whyLost(error: unknown): "forbidden" | "not-found" | undefined {
  const code = isNoviError(error) ? error.code : undefined;
  return code === "forbidden" || code === "not-found" ? code : undefined;
}

/**
 * What a page shows of the thing it is about. One that has been read stays
 * on screen when reading it again fails, with whatever is open or typed in
 * it and the revision a draft was started from: only a refusal takes it,
 * and then for good, since the cache holds nothing of what was refused
 * (`createQueryClient`): a page closed by one stays closed until a read
 * succeeds.
 */
export function keptRead<T>(read: UseQueryResult<T>): KeptRead<T> {
  if (read.isPending) return { state: "pending" };
  if (!read.isError) return { state: "shown", data: read.data, unread: undefined };
  const { data, error } = read;
  const again = { retrying: read.isRefetching, retry: () => void read.refetch() };
  const why = whyLost(error);
  if (why) return { state: "lost", why, error, ...again };
  if (data === undefined) return { state: "lost", why: "failed", error, ...again };
  return { state: "shown", data, unread: again };
}

/** What several readings on one page say as one: Retry asks for each that failed. */
export function allUnread(...reads: readonly (ReadAgain | undefined)[]): ReadAgain | undefined {
  const failed = reads.filter((read) => read !== undefined);
  if (failed.length === 0) return undefined;
  return {
    retrying: failed.some((read) => read.retrying),
    retry: () => {
      for (const read of failed) read.retry();
    },
  };
}
