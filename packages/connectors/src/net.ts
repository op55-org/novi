import { Socket } from "node:net";
import { NoviError } from "@novi/core";
import type { ConnectContext } from "./types.ts";

/**
 * A TCP socket for a database client that connects only to an address the
 * context has checked: when the client calls `connect(port, host)`, the
 * host is resolved and checked first, and the socket connects to the
 * address that was checked, so no second lookup can lead elsewhere. The
 * client still knows the host by name, for TLS.
 *
 * A refusal destroys the socket with the context's `NoviError`, which the
 * client reports as its connection error. Unix sockets are refused.
 */
export function checkedSocket(context: ConnectContext, signal?: AbortSignal): Socket {
  const socket = new Socket({ signal });
  const connect = socket.connect.bind(socket) as (port: number, host: string) => Socket;
  socket.connect = ((...args: unknown[]) => {
    const [port, host] = args;
    if (typeof port !== "number" || typeof host !== "string") {
      process.nextTick(() =>
        socket.destroy(
          new NoviError(
            "forbidden",
            "Novi connects to databases over the network only. Enter a host name and port.",
          ),
        ),
      );
      return socket;
    }
    context.resolveHost(host, port).then(
      ({ address }) => {
        if (!socket.destroyed) connect(port, address);
      },
      (error: unknown) => socket.destroy(error instanceof Error ? error : new Error(String(error))),
    );
    return socket;
  }) as Socket["connect"];
  return socket;
}

/** A checked socket already connecting to `host` and `port`. */
export function connectChecked(context: ConnectContext, host: string, port: number): Socket {
  const socket = checkedSocket(context);
  socket.connect(port, host);
  return socket;
}
