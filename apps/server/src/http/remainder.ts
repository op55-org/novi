import type { IncomingMessage, ServerResponse } from "node:http";
import { BODY_LIMIT_BYTES, readBody } from "./body.ts";

// Allow a whole part in flight, even if the answer came at its first byte.
const DISCARD_BYTES = BODY_LIMIT_BYTES;
// Give an upload time to finish without holding a stalled sender for a whole request timeout.
const DISCARD_MS = 5_000;
// Bound the extra sockets, timers and traffic (16 whole parts, 64 MiB) on one server.
const DISCARD_CONNECTIONS = 16;

/**
 * Let the sender finish writing before closing over unread data can reset the connection
 * and lose the answer. One allowance per listener, independent of the route or its caller.
 */
export function createRemainderHandler() {
  let active = 0;
  return (request: Request, incoming: IncomingMessage, outgoing: ServerResponse) => {
    const { socket } = incoming;
    if (incoming.complete || socket.destroyed) return;
    if (active >= DISCARD_CONNECTIONS) {
      outgoing.setHeader("Connection", "close");
      return;
    }

    // If the sender asked to close, defer Node's automatic close until the last byte.
    // Do not advertise a persistent connection to that sender.
    const close = !outgoing.shouldKeepAlive;
    if (close) {
      outgoing.shouldKeepAlive = true;
      outgoing.removeHeader("Connection");
    }

    // Run before Node's finish handler: otherwise it discards unread input without
    // counting it and removes data listeners. Nothing here delays the answer.
    outgoing.prependOnceListener("finish", () => {
      if (socket.destroyed) return;
      if (incoming.complete) {
        if (close) socket.destroySoon();
        return;
      }
      // Other answers may have finished between choosing the headers and flushing them.
      if (active >= DISCARD_CONNECTIONS) {
        socket.destroySoon();
        return;
      }
      active++;
      const timer = setTimeout(() => socket.destroySoon(), DISCARD_MS);
      timer.unref();
      let bytes = 0;
      function discard(chunk: Buffer) {
        bytes += chunk.byteLength;
        if (bytes <= DISCARD_BYTES) return;
        // Once: until the socket has closed, each further call would add a listener to it.
        incoming.off("data", discard);
        socket.destroySoon();
      }
      function release() {
        active--;
        clearTimeout(timer);
        incoming.off("data", discard);
        incoming.off("end", end);
        socket.off("close", release);
      }
      function end() {
        if (socket.destroyed) return; // The close listener releases the place.
        if (close) socket.destroySoon();
        release();
      }
      socket.once("close", release);
      if (request.bodyUsed) {
        // A partially consumed Web stream owns the input and can pause the Node stream.
        // Finish through the same reader, without a decoder or a destination.
        void readBody(request, DISCARD_BYTES).then(end, () => socket.destroySoon());
      } else {
        // Don't open a Web stream for a refused sender. Count the parser's chunks as-is.
        incoming.once("end", end);
        incoming.on("data", discard);
        incoming.resume();
      }
    });
  };
}
