import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { ConnectContext } from "./types.ts";

/** One request to a driver's server, over its checked connections. */
export interface AgentRequest {
  /** From `checkedAgent`, whose TLS setting `tls` repeats. */
  agent: http.Agent;
  tls: CheckedAgentOptions["tls"];
  host: string;
  port: number;
  method: string;
  /** The path with its query. */
  path: string;
  headers: Readonly<Record<string, string>>;
  body?: Buffer | undefined;
  /** Aborting closes the request's connection, unless its answer has all arrived. */
  signal?: AbortSignal | undefined;
  /** How long the server has until its answer begins, a wait for a connection included; no limit where absent. */
  answerMs?: number | undefined;
}

/**
 * Sends a request and resolves with its response once its headers arrived,
 * whatever its status; its body is the caller's to read or destroy.
 * Redirects are not followed: a `Location` is another host's word for where
 * to send credentials. Rejects where the request fails before that, with an
 * `AbortError` once `signal` is aborted, and with the code `ETIMEDOUT` where
 * no answer began within `answerMs`.
 */
export function sendRequest(request: AgentRequest): Promise<http.IncomingMessage> {
  const { signal, body, answerMs } = request;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const sent = (request.tls === "disable" ? http : https).request({
      agent: request.agent,
      host: request.host,
      port: request.port,
      method: request.method,
      path: request.path,
      headers: {
        ...request.headers,
        ...(body === undefined ? {} : { "Content-Length": body.length }),
      },
    });
    // Aborting closes the request until its answer arrives, then the
    // answer, whose connection is closed only if it has not all arrived:
    // one that has is back in the pool, and may carry another request.
    let answer: http.IncomingMessage | undefined;
    const abort = () => (answer === undefined ? sent.destroy(aborted()) : answer.destroy());
    signal?.addEventListener("abort", abort, { once: true });
    const late =
      answerMs === undefined ? undefined : setTimeout(() => sent.destroy(unanswered()), answerMs);
    late?.unref();
    sent.once("close", () => {
      clearTimeout(late);
      signal?.removeEventListener("abort", abort);
    });
    sent.once("response", (response: http.IncomingMessage) => {
      clearTimeout(late);
      answer = response;
      // Its reader sees an error as it reads; a response nobody reads any
      // more must not end the process when it is closed.
      response.on("error", () => undefined);
      resolve(response);
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

/** The error a request ends with when its run or its own time limit stops it. */
function aborted(): Error {
  return Object.assign(new Error("The request was aborted."), { name: "AbortError" });
}

/** The error a request ends with when no answer began in time, with the code of a connection that got none. */
function unanswered(): Error {
  return Object.assign(new Error("No answer came in time."), { code: "ETIMEDOUT" });
}

/**
 * The check of a server's host that comes before each request to it, made
 * once: a socket checks a name again as it connects (`checkedAgent`), but
 * connects to an address without looking anything up. A check that failed is
 * made again by the next request, since a name may be found by then.
 */
export function hostCheck(
  host: string,
  port: number,
  context: Pick<ConnectContext, "resolveHost">,
): () => Promise<void> {
  let checked: Promise<void> | null = null;
  return () => {
    checked ??= context.resolveHost(host, port).then(
      () => undefined,
      (error: unknown) => {
        checked = null;
        throw error;
      },
    );
    return checked;
  };
}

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
