import {
  authRoutes,
  isNoviError,
  type Me,
  meRoutes,
  type RouteContract,
  type RouteInput,
  type RouteResponse,
} from "@novi/core";
import {
  QueryCache,
  QueryClient,
  queryOptions,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { apiKey, call } from "./api.ts";
import type { CallArgs } from "./client.ts";
import { whyLost } from "./kept-read.ts";
import { watchTableAccess } from "./tables.ts";

/**
 * Server state, cached by TanStack Query. Each contract's answers are kept
 * under a key made from the contract's path and its input, so everything
 * about a route can be invalidated by its path:
 *
 * ```ts
 * useQuery(apiQuery(collectionRoutes.items, { params: { id } }));
 * queryClient.invalidateQueries({ queryKey: apiKey(collectionRoutes.items) });
 * ```
 */

export { apiKey } from "./api.ts";

/** Query options that fetch a contract's answer for an input. */
export function apiQuery<R extends RouteContract>(contract: R, ...args: CallArgs<R>) {
  const [input] = args;
  return queryOptions<RouteResponse<R>>({
    queryKey: apiKey(contract, input ?? ({} as RouteInput<R>)),
    queryFn: ({ signal }) => call(contract, ...([input, { signal }] as unknown as CallArgs<R>)),
  });
}

/** The prefix of query result keys; their defaults differ from the API's (see below). */
export const RUN_KEY = "run";

/** Whether an error is the server's refusal, which asking again will not change. */
export function isRefusal(error: unknown): boolean {
  return isNoviError(error) && error.status >= 400 && error.status < 500;
}

/**
 * The app's query cache. Refusals (4xx) are not retried. Query results
 * (keys starting with `RUN_KEY`) are large and costly: they are not
 * refetched when the window regains focus, not compared for structural
 * sharing, and dropped soon after nothing shows them.
 *
 * A read that is refused, or whose thing is not there, ends what was read
 * before (`whyLost`): nothing of it can be shown again, whatever the next
 * read comes to, until one succeeds.
 */
export function createQueryClient(): QueryClient {
  const client = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (query.queryKey[0] === RUN_KEY || query.state.data === undefined) return;
        if (whyLost(error)) query.setState({ data: undefined });
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: (failures, error) => !isRefusal(error) && failures < 2,
      },
      mutations: { retry: false },
    },
  });
  client.setQueryDefaults([RUN_KEY], {
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    structuralSharing: false,
  });
  watchTableAccess(client);
  return client;
}

/** Whether setup is needed, whether someone is signed in, and the ways to sign in. */
export const authStatusQuery = () => ({ ...apiQuery(authRoutes.status), staleTime: 0 });

/** The signed-in person. */
export const meQuery = () => apiQuery(meRoutes.get);

/**
 * The signed-in person, for screens inside the app, where the route guard
 * has already loaded them.
 */
export function useMe(): Me {
  return useSuspenseQuery(meQuery()).data;
}

/** The person, or null while loading or when no one is signed in. For screens outside the guard. */
export function useMaybeMe(): Me | null {
  return useQuery({ ...meQuery(), enabled: false }).data ?? null;
}
