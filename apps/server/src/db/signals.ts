import { type SQL, sql } from "drizzle-orm";
import pg from "pg";
import type { Logger } from "../platform/logger.ts";
import type { Database } from "./database.ts";
import type { EmbeddedClient } from "./kept-statements.ts";
import { DATABASE_LIMITS } from "./limits.ts";

/**
 * Signals between servers on one application database: one server
 * publishes on a channel, and every server listening on it is told, the
 * one that published included. They are `NOTIFY` and `LISTEN`: in
 * PostgreSQL mode on a connection each server keeps for listening, in
 * embedded mode on the one session there is, for what a server tells itself.
 *
 * A signal sent in a transaction (`notifying`) is told when that commits,
 * and never when it rolls back.
 *
 * A signal only says "look again". Whatever it is about is in the database,
 * and every waiter also looks on its own at a bounded interval, more often
 * while signals do not reach it (`listening` is false): a signal lost to a
 * dropped connection delays a waiter, and never leaves it waiting forever.
 */

/** The channels servers signal on. */
const SIGNAL_CHANNELS = ["novi_shares", "novi_executions", "novi_limits", "novi_jobs"] as const;
export type SignalChannel = (typeof SIGNAL_CHANNELS)[number];

/**
 * Tells `payload` on `channel` as part of the statement this stands in: in
 * the `RETURNING` of a write, once for each row it wrote.
 */
export const notifying = (channel: SignalChannel, payload: string): SQL =>
  sql`pg_notify(${channel}, ${payload})`;

export interface Signals {
  /** Whether signals reach this server now; while they do not, waiters look more often. */
  readonly listening: boolean;
  /** Tells every listening server; `payload` is at most a few hundred bytes. Never throws. */
  publish(channel: SignalChannel, payload: string): Promise<void>;
  /** Calls `listener` with each payload published on `channel`; returns what stops it. */
  subscribe(channel: SignalChannel, listener: (payload: string) => void): () => void;
  /** Stops listening. */
  close(): Promise<void>;
}

/** Signals that reach no one: every waiter looks on its own. */
export const noSignals: Signals = {
  listening: false,
  publish: async () => {},
  subscribe: () => () => {},
  close: async () => {},
};

/** The listeners of each channel, called in the order they subscribed. */
class Listeners {
  readonly #byChannel = new Map<string, Set<(payload: string) => void>>();

  add(channel: string, listener: (payload: string) => void): () => void {
    let set = this.#byChannel.get(channel);
    if (!set) {
      set = new Set();
      this.#byChannel.set(channel, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  call(channel: string, payload: string, logger: Logger): void {
    for (const listener of this.#byChannel.get(channel) ?? []) {
      try {
        listener(payload);
      } catch (error) {
        logger.warn("A listener for a signal from another server failed.", { channel, error });
      }
    }
  }
}

/** `Signals.publish` by a statement of its own through `db`. */
const publishing =
  (db: Database, logger: Logger): Signals["publish"] =>
  async (channel, payload) => {
    try {
      await db.execute(sql`select ${notifying(channel, payload)}`);
    } catch (error) {
      logger.warn("Signalling other servers failed; they will look on their own.", {
        channel,
        error,
      });
    }
  };

/** How long to wait before listening again after the connection was lost, at most. */
const RECONNECT_MAX_MS = 30_000;

/**
 * `LISTEN` on a connection of its own to the PostgreSQL at `url`, named
 * `name` there, and `NOTIFY` through `db`. A lost connection is opened
 * again, waiting longer each time it fails (up to 30 seconds); meanwhile
 * `listening` is false. The connection keeps alive, so one whose database
 * went away silently is found lost.
 */
export function postgresSignals(
  url: string,
  db: Database,
  logger: Logger,
  name = "novi-listen",
): Signals {
  const listeners = new Listeners();
  let client: pg.Client | null = null;
  let listening = false;
  let closed = false;
  let retryMs = 500;
  let retry: NodeJS.Timeout | null = null;

  const connect = async (): Promise<void> => {
    if (closed) return;
    const next = new pg.Client({
      connectionString: url,
      application_name: name,
      connectionTimeoutMillis: DATABASE_LIMITS.connectMs,
      keepAlive: true,
      keepAliveInitialDelayMillis: DATABASE_LIMITS.keepAliveMs,
    });
    const lost = (error?: unknown) => {
      if (client !== next) return;
      client = null;
      listening = false;
      if (error)
        logger.warn(
          "Listening for other servers' signals stopped; Novi looks more often until it listens again.",
          { error },
        );
      next.end().catch(() => {});
      schedule();
    };
    next.on("error", (error) => lost(error));
    next.on("end", () => lost());
    next.on("notification", (message) => {
      if (message.payload !== undefined) listeners.call(message.channel, message.payload, logger);
    });
    client = next;
    try {
      await next.connect();
      // Fixed names, not input: quoted as identifiers all the same.
      for (const channel of SIGNAL_CHANNELS) await next.query(`LISTEN "${channel}"`);
      if (closed) {
        await next.end();
        return;
      }
      listening = true;
      retryMs = 500;
    } catch (error) {
      lost(error);
    }
  };

  const schedule = () => {
    if (closed || retry) return;
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, retryMs);
    retry.unref();
    retryMs = Math.min(RECONNECT_MAX_MS, retryMs * 2);
  };

  void connect();

  return {
    get listening() {
      return listening;
    },
    publish: publishing(db, logger),
    subscribe: (channel, listener) => listeners.add(channel, listener),
    async close() {
      closed = true;
      if (retry) clearTimeout(retry);
      const current = client;
      client = null;
      listening = false;
      await current?.end().catch(() => {});
    },
  };
}

/**
 * `LISTEN` and `NOTIFY` on the embedded database's one session, for the one
 * server that has it. Nothing is lost there: a statement hands over what it
 * told as it ends.
 */
export function embeddedSignals(client: EmbeddedClient, db: Database, logger: Logger): Signals {
  const listeners = new Listeners();
  let listening = false;
  const forget = client.onNotification((channel, payload) =>
    listeners.call(channel, payload, logger),
  );
  const listen = async () => {
    try {
      for (const channel of SIGNAL_CHANNELS) await client.exec(`LISTEN "${channel}"`);
      listening = true;
    } catch (error) {
      logger.warn("Listening for signals failed; Novi looks for its work now and then.", { error });
    }
  };
  void listen();
  return {
    get listening() {
      return listening;
    },
    publish: publishing(db, logger),
    subscribe: (channel, listener) => listeners.add(channel, listener),
    async close() {
      listening = false;
      forget();
    },
  };
}
