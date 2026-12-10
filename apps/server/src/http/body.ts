import type { Context } from "hono";
import type { AppEnv } from "./router.ts";

/**
 * A request's body as text, or null when the request ended before all of
 * it arrived: Node closed it at the bound on how long a request may take
 * (`HTTP_TIMING` in `start.ts`), or its client went away. Nobody waits for
 * such a request's answer, so the caller answers it as refused, never as a
 * fault of the server: a client that stalls on purpose fills no error log.
 * Any other failure, a body over its limit among them, is thrown as it was.
 */
export async function bodyText(c: Context<AppEnv>): Promise<string | null> {
  try {
    return await c.req.text();
  } catch (error) {
    if (requestGone(c.env)) return null;
    throw error;
  }
}

/** Whether the Node adapter's request (`env.incoming`) was ended before its body was read. */
function requestGone(env: unknown): boolean {
  if (typeof env !== "object" || env === null || !("incoming" in env)) return false;
  const incoming = env.incoming;
  if (typeof incoming !== "object" || incoming === null) return false;
  return (
    ("destroyed" in incoming && incoming.destroyed === true) ||
    ("aborted" in incoming && incoming.aborted === true)
  );
}

/** What a request that ended before its body arrived is told, though no one reads it. */
export const BODY_CUT_SHORT = "The request ended before its body arrived.";
