import { type AgentSettings, isNoviError } from "@novi/core";
import { type RateLimit, takeAttempt } from "../identity/rate-limit.ts";
import type { Services } from "../services.ts";

/**
 * The limit on requests in front of the protocol: every request that
 * reaches `/mcp` with a live token counts, whatever it asks (a tool call,
 * a list of tools, a notification, something the protocol library refuses),
 * for its token and for its person across their tokens. It is counted
 * before the body is read and before anything else is done, in the
 * application database on its clock as the other limits are, so every
 * server counts the same. A request past it costs a read and nothing else.
 *
 * The budgets count tool calls and what they use, for a day; this bounds
 * how fast anything at all arrives, for a minute.
 */

/** How long a request limit's window lasts. */
export const REQUEST_WINDOW_MS = 60_000;

/** A request refused by the limit: whose limit, and in how many seconds to try again. */
export interface RequestRefused {
  whose: "token" | "person";
  retryAfterSeconds: number;
}

/**
 * Counts one request against the token's limit and then the person's;
 * answers null when it may go on, or what refused it. A request the
 * person's limit refuses stays counted on the token's.
 */
export async function takeRequest(
  services: Pick<Services, "db">,
  settings: AgentSettings,
  who: { tokenId: string; userId: string },
): Promise<RequestRefused | null> {
  const limits: [RequestRefused["whose"], RateLimit, string][] = [
    [
      "token",
      {
        name: "agent-requests-token",
        max: settings.requestsPerMinute.token,
        windowMs: REQUEST_WINDOW_MS,
      },
      who.tokenId,
    ],
    [
      "person",
      {
        name: "agent-requests-person",
        max: settings.requestsPerMinute.person,
        windowMs: REQUEST_WINDOW_MS,
      },
      who.userId,
    ],
  ];
  for (const [whose, limit, subject] of limits) {
    try {
      await takeAttempt(services, limit, subject);
    } catch (error) {
      if (!isNoviError(error) || error.code !== "rate-limited") throw error;
      const retry = error.details?.retryAfterSeconds;
      return { whose, retryAfterSeconds: typeof retry === "number" ? retry : 60 };
    }
  }
  return null;
}
