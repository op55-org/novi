import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { ConnectContext } from "./types.ts";

/** How a driver that speaks HTTP reaches its server. */
export interface CheckedAgentOptions {
  /** The server's port, which every address is checked with. */
  port: number;
  /** TLS verified, TLS without checking the certificate, or plain HTTP. */
  tls: "verify" | "require" | "disable";
  /** The authority that signed the server's certificate (PEM), when `tls` is `verify`. */
  ca?: string | undefined;
  /** Connections at most, and kept open at most. */
  size: number;
  /**
   * A pooled connection unused this long is closed, in milliseconds: less
   * than the server's own idle limit, so a request never goes out on a
   * connection the server is closing.
   */
  idleMs: number;
}

/**
 * The connections to a server, at most `size` at once, each host checked as
 * it connects (`ConnectContext.resolveHost`), so a name that resolves to an
 * address the operator does not allow is never reached, however it resolves
 * later.
 */
export function checkedAgent(options: CheckedAgentOptions, context: ConnectContext): http.Agent {
  const lookup = (
    hostname: string,
    lookupOptions: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ) => {
    context.resolveHost(hostname, options.port).then(
      ({ address, family }) => {
        if (lookupOptions.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      (error: unknown) => callback(error),
    );
  };
  const common = {
    keepAlive: true,
    maxSockets: options.size,
    maxFreeSockets: options.size,
    lookup,
  };
  const agent =
    options.tls === "disable"
      ? new http.Agent(common as http.AgentOptions)
      : new https.Agent({
          ...(common as https.AgentOptions),
          rejectUnauthorized: options.tls === "verify",
          ...(options.tls === "verify" && options.ca !== undefined ? { ca: options.ca } : {}),
        });
  // Whether each pooled connection is idle. Its listener is added once; each
  // request only starts and stops the idle timer.
  const idle = new WeakMap<Socket, boolean>();
  agent.on("free", (socket: Socket) => {
    if (!idle.has(socket)) {
      socket.on("timeout", () => {
        if (idle.get(socket) === true) socket.destroy();
      });
    }
    idle.set(socket, true);
    socket.setTimeout(options.idleMs);
  });
  const reuse = agent.reuseSocket.bind(agent);
  agent.reuseSocket = (socket, request) => {
    idle.set(socket as Socket, false);
    (socket as Socket).setTimeout(0);
    reuse(socket, request);
  };
  return agent;
}
