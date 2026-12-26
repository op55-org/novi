import { addressKey, type RateLimit, takeAttempt } from "../../identity/rate-limit.ts";
import type { RequestInfo, Services } from "../../services.ts";

/**
 * Requests of one address (an IPv6 address by its /64) that the
 * authorization server refused, whatever the reason: 100 in 15 minutes, as
 * the endpoint counts tokens that are not live. A request that is taken is
 * neither counted nor refused by it, nor is one refused by another limit,
 * which counted it, or by a path that does not exist here. So another
 * site's page, which can fill it from its visitor's browser, changes only
 * the words that visitor's address is refused in.
 */
export const REFUSALS_PER_ADDRESS: RateLimit = {
  name: "agent-authorization-address",
  max: 100,
  windowMs: 15 * 60_000,
};

/**
 * Counts a refusal against the address it answers, or throws `rate-limited`
 * past the limit, which is then the answer. Every refusal comes here: at
 * the protocol's paths by its status (`endpoints.ts`), and at the page's
 * routes as it is thrown (`connect.ts`).
 */
export async function countRefusal(
  services: Pick<Services, "db">,
  request: Pick<RequestInfo, "ipAddress">,
): Promise<void> {
  await takeAttempt(services, REFUSALS_PER_ADDRESS, addressKey(request.ipAddress));
}
