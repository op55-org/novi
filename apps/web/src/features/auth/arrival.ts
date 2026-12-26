import { type AuthStatus, authRoutes, isNoviError, type SignInMethod } from "@novi/core";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { authStatusQuery, call } from "../../api/index.ts";

/**
 * Going on by itself with a provider that says who this page's requests
 * are from (a proxy that has signed the person in already): the page asks
 * for a session at once, with nothing to press. It asks once while it holds
 * this session's answers, so a refusal is said on the sign-in page and
 * asked again only when the person presses to go on.
 */

/** The provider the page goes on with by itself, if there is one. */
const arrivingIn = (status: AuthStatus): SignInMethod | undefined =>
  status.signedIn ? undefined : status.methods.find((method) => method.arriving === true);

/** Kept as an answer is, so that two pages asking at once ask one time. */
const arrivalQuery = ({ id }: SignInMethod) =>
  queryOptions({
    queryKey: ["auth", "arrival", id],
    queryFn: ({ signal }) =>
      call(authRoutes.continueThrough, { params: { id }, body: { asked: false } }, { signal }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Why going on by itself signed no one in; null when it did, or was not asked for. */
export function arrivalError(queryClient: QueryClient, status: AuthStatus): Error | null {
  const method = arrivingIn(status);
  return method ? (queryClient.getQueryState(arrivalQuery(method).queryKey)?.error ?? null) : null;
}

/** Goes on where the status says to; resolves with the status as it is after. */
export async function arrive(queryClient: QueryClient, status: AuthStatus): Promise<AuthStatus> {
  const method = arrivingIn(status);
  if (!method || arrivalError(queryClient, status)) return status;
  try {
    await queryClient.fetchQuery(arrivalQuery(method));
  } catch (error) {
    if (!isNoviError(error)) throw error;
    return status;
  }
  const arrived = { ...status, signedIn: true };
  queryClient.setQueryData(authStatusQuery().queryKey, arrived);
  return arrived;
}
