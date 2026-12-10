import type { Logger } from "../platform/logger.ts";
import type { Readiness } from "./database.ts";

/**
 * How often a server looks at whether its database is still at its schema:
 * the most an older server goes on answering requests after a newer
 * release migrated the database. (Its transactions are refused from the
 * migration's commit on: `database.ts`, `fenced`.)
 */
export const SCHEMA_POLL_MS = 5_000;

/**
 * Whether a newer release has upgraded the database, as the server last
 * looked: `needs` names the release the database needs. Requests are
 * refused while it says so.
 */
export interface SchemaWatch {
  /** The release the database needs, when a newer one upgraded it; null while it is this one's (or not known yet). */
  needs(): { release: string | null } | null;
  /** Looks now. */
  refresh(): Promise<Readiness>;
  /** Looks every `SCHEMA_POLL_MS`, from now. */
  start(): void;
  stop(): void;
}

export function createSchemaWatch(
  ready: () => Promise<Readiness>,
  logger: Logger,
  everyMs = SCHEMA_POLL_MS,
): SchemaWatch {
  let needs: { release: string | null } | null = null;
  let timer: NodeJS.Timeout | null = null;
  const refresh = async (): Promise<Readiness> => {
    const state = await ready();
    const now = state.ok ? null : (state.needs ?? null);
    // A database that did not answer says nothing of its schema: what was seen stands.
    if (state.ok || state.needs !== undefined) {
      if (now !== null && needs === null) {
        logger.error(
          "A newer release of Novi upgraded the database; this server refuses requests.",
          {
            reason: state.ok ? null : state.reason,
          },
        );
      }
      needs = now;
    }
    return state;
  };
  return {
    needs: () => needs,
    refresh,
    start() {
      if (timer !== null) return;
      const tick = () => {
        void refresh()
          .catch((error: unknown) =>
            logger.warn("Looking at the database's schema failed.", { error }),
          )
          .finally(() => {
            if (timer !== null) timer = setTimeout(tick, everyMs).unref();
          });
      };
      timer = setTimeout(tick, everyMs).unref();
    },
    stop() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
