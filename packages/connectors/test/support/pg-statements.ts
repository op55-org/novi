import { createConnection, createServer, type Socket } from "node:net";
import pg from "pg";

/** Statements a `pg` client was given before it had answered the one before, while watched. */
export interface Overlaps {
  /** The text of each such statement, in the order given. */
  readonly texts: string[];
  /** Stops watching. */
  stop(): void;
}

/**
 * Watches every `pg` client for a statement given while one given before it
 * has not been answered. `pg` queues such a statement, warns of it from the
 * third at once, and says it will stop queueing them; a connection answers
 * one statement at a time. Statements answered by a promise are followed; a
 * cursor is not, so one is never counted as unanswered.
 */
export function watchOverlaps(): Overlaps {
  const prototype = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = prototype.query;
  const unanswered = new WeakMap<object, number>();
  const texts: string[] = [];
  prototype.query = function (this: object, ...args: unknown[]): unknown {
    const before = unanswered.get(this) ?? 0;
    if (before > 0) texts.push(textOf(args[0]));
    const answer = Reflect.apply(original, this, args);
    if (answer instanceof Promise) {
      unanswered.set(this, before + 1);
      const answered = () => unanswered.set(this, (unanswered.get(this) ?? 1) - 1);
      answer.then(answered, answered);
    }
    return answer;
  };
  return {
    texts,
    stop: () => {
      prototype.query = original;
    },
  };
}

function textOf(statement: unknown): string {
  if (typeof statement === "string") return statement;
  if (typeof statement === "object" && statement !== null && "text" in statement) {
    return String(statement.text);
  }
  return "a statement";
}

/** A relay that can hold back a server's answers; see `holdingRelay`. */
export interface HoldingRelay {
  /** The local port it listens on. */
  readonly port: number;
  /** From now on, the next connection whose client sends `trigger` has its answers held. */
  arm(): void;
  /** Settles once a connection's answers are held. */
  readonly holding: Promise<void>;
  /** Settles when both sockets of the held connection have closed. */
  readonly disconnected: Promise<void>;
  /** Lets the held answers through, and every answer after them. */
  release(): void;
  close(): Promise<void>;
}

/**
 * A TCP relay on a local port of its own to the server on `port`, which,
 * once armed, holds back the server's answers on the first connection whose
 * client sends bytes containing `trigger`, until released: a statement kept
 * in flight for as long as a test needs. With a prefix, pass that many
 * bytes of the reply through before holding the rest.
 */
export async function holdingRelay(
  port: number,
  trigger: string,
  prefix = 0,
): Promise<HoldingRelay> {
  const sockets = new Set<Socket>();
  let armed = false;
  let held: { client: Socket; chunks: Buffer[] } | null = null;
  let released = false;
  let markHolding: () => void = () => {};
  const holding = new Promise<void>((resolve) => {
    markHolding = resolve;
  });
  let markDisconnected = () => {};
  const disconnected = new Promise<void>((resolve) => {
    markDisconnected = resolve;
  });
  const server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port });
    sockets.add(client);
    sockets.add(upstream);
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      socket.on("error", end).on("close", () => {
        sockets.delete(socket);
        end();
        if (held?.client === client && !sockets.has(client) && !sockets.has(upstream))
          markDisconnected();
      });
    }
    client.on("data", (chunk: Buffer) => {
      if (armed && held === null && chunk.toString("latin1").includes(trigger)) {
        held = { client, chunks: [] };
        if (prefix === 0) markHolding();
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (held?.client !== client || released) {
        client.write(chunk);
        return;
      }
      if (prefix > 0) {
        const sent = Math.min(prefix, chunk.length);
        client.write(chunk.subarray(0, sent));
        chunk = chunk.subarray(sent);
        prefix -= sent;
        if (prefix === 0) markHolding();
      }
      held.chunks.push(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("The relay has no port.");
  return {
    port: address.port,
    arm: () => {
      armed = true;
    },
    holding,
    disconnected,
    release: () => {
      released = true;
      if (held === null) return;
      for (const chunk of held.chunks) held.client.write(chunk);
      held.chunks = [];
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
