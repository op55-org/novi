import type { RateLimit } from "../../identity/rate-limit.ts";

/**
 * Requests of one address (an IPv6 address by its /64) that the
 * authorization server refused, whatever the reason: 100 in 15 minutes, as
 * the endpoint counts tokens that are not live. A request that is taken is
 * neither counted nor refused by it.
 */
export const REFUSALS_PER_ADDRESS: RateLimit = {
  name: "agent-authorization-address",
  max: 100,
  windowMs: 15 * 60_000,
};
