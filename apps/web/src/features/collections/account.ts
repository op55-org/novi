import {
  notifyManager,
  type QueryClient,
  type UseQueryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

/** What a dialog that asks before something irreversible knows of what it would do. */
export interface Account<T> {
  /** The server's account, of the revision the page names; nothing can be confirmed without it. */
  account: T | undefined;
  /** The account, or the thing it is about, is being read. */
  reading: boolean;
  /** Why there is no account. */
  error: Error | null;
  /** The thing and its account were read again and are of two revisions still. */
  apart: boolean;
  /** Reads the thing and its account again, together. */
  readAgain: () => Promise<void>;
}

/**
 * The server's account of something irreversible, read afresh for each
 * opening of the dialog that asks. The page names the thing from a read of
 * its own (`named` is that one's revision), so the two can be of different
 * revisions. Then neither is out of date by itself for the dialog to know:
 * both are read again together, once for the two revisions that met, and
 * after that when the person asks.
 */
export function useAccount<T extends { revision: number }>(
  query: UseQueryOptions<T>,
  named: number,
  /** Reads again what the page names the thing from; a function that stays the same. */
  readNamed: (client: QueryClient) => Promise<void>,
): Account<T> {
  const client = useQueryClient();
  const { data, error, isError, isFetching, refetch } = useQuery({
    ...query,
    // An account from another opening is not shown, and none is replaced under the person's pointer.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [together, setTogether] = useState(false);
  const [met, setMet] = useState<string | null>(null);
  const readAgain = useCallback(async () => {
    setTogether(true);
    await Promise.all([readNamed(client), refetch()]);
    // After the answers themselves, which the cache hands to the page in its own turn.
    notifyManager.schedule(() => setTogether(false));
  }, [client, readNamed, refetch]);

  const read = isFetching || together || isError ? undefined : data;
  const pair =
    read === undefined || read.revision === named ? null : `${named} and ${read.revision}`;
  const first = pair !== null && pair !== met;
  useEffect(() => {
    if (!first) return;
    setMet(pair);
    void readAgain();
  }, [first, pair, readAgain]);

  return {
    account: pair === null ? read : undefined,
    reading: isFetching || together || first,
    error,
    apart: pair !== null && !first,
    readAgain,
  };
}
