import { once } from "node:events";
import { IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import type { ServerType } from "@hono/node-server";
import { UPLOAD_PART_BYTES } from "@novi/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readBody } from "../src/http/body.ts";
import { createHttpServer } from "../src/start.ts";

let http: ServerType;
let port: number;
let incoming: IncomingMessage;
const clients = new Set<Socket>();

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  http = createHttpServer(async (req, env) => {
    if (!env || !("incoming" in env) || !(env.incoming instanceof IncomingMessage))
      throw new Error("Expected a Node request");
    incoming = env.incoming;
    if (req.headers.has("x-read")) {
      await expect(readBody(req, 1)).rejects.toMatchObject({ code: "invalid-request" });
    }
    return new Response("refused", { status: 401 });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  port = address.port;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of clients) socket.destroy();
  clients.clear();
  await new Promise((resolve) => http.close(resolve));
});

// Hold each request open at the complete answer. Only the partial read sends a first chunk.
async function open(connection = "keep-alive", partial = false) {
  const client = createConnection({ host: "127.0.0.1", port });
  clients.add(client);
  const closed = new Promise<void>((resolve) => client.on("close", () => resolve()));
  const start = partial ? "X-Read: yes\r\n\r\n2\r\nab\r\n" : "\r\n";
  client.write(
    `POST / HTTP/1.1\r\nHost: novi.test\r\nConnection: ${connection}\r\nTransfer-Encoding: chunked\r\n${start}`,
  );
  let reply = "";
  while (!reply.endsWith("\r\n\r\nrefused")) {
    const [chunk] = await once(client, "data");
    reply += chunk;
  }
  expect(reply).toMatch(/^HTTP\/1.1 401 /);
  return { client, socket: incoming.socket, closed, request: incoming };
}

it("closes on the first byte past one whole part after answering", async () => {
  const { client, socket, closed } = await open();
  expect(socket.writableEnded).toBe(false);
  // Observe the server's progress only after it has answered and started discarding.
  const header = `${(UPLOAD_PART_BYTES + 1).toString(16)}\r\n`;
  let received = 0;
  const counted = new Promise<void>((resolve) => {
    socket.on("data", (chunk) => {
      received += chunk.length;
      if (received === header.length + UPLOAD_PART_BYTES) resolve();
    });
  });
  client.write(header);
  client.write(Buffer.alloc(UPLOAD_PART_BYTES));
  await counted;
  expect(socket.writableEnded).toBe(false);
  const past = once(socket, "data");
  client.write("!");
  await past;
  expect(socket.writableEnded).toBe(true);
  await closed;
});

it("ends the connection once, however much arrives past one whole part", async () => {
  const { client, socket, closed } = await open();
  // The sender keeps writing into a connection the server has ended.
  client.on("error", () => {});
  const ended = vi.spyOn(socket, "destroySoon");
  const past = 32 * 65_536;
  client.write(`${(UPLOAD_PART_BYTES + past).toString(16)}\r\n`);
  client.write(Buffer.alloc(UPLOAD_PART_BYTES + past));
  await closed;
  expect(ended).toHaveBeenCalledTimes(1);
});

it("closes a sender that stops after the answer when the discard timer fires", async () => {
  const { socket, closed } = await open();
  expect(socket.writableEnded).toBe(false);
  await vi.advanceTimersByTimeAsync(4999);
  expect(socket.writableEnded).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.writableEnded).toBe(true);
  await closed;
});

it("gives sixteen senders room, closes the next and returns places on end or disconnect", async () => {
  const held = [];
  for (let i = 0; i < 16; i++) held.push(await open());
  expect(held.every(({ socket }) => !socket.writableEnded)).toBe(true);
  const extra = await open();
  expect(extra.socket.writableEnded).toBe(true);
  await extra.closed;
  const [finished, gone] = held;
  if (!finished || !gone) throw new Error("Missing senders");
  const ended = once(finished.request, "end");
  finished.client.write("0\r\n\r\n");
  await ended;
  const disconnected = new Promise<void>((resolve) => gone.socket.once("close", () => resolve()));
  gone.client.destroy();
  await disconnected;
  expect((await open()).socket.writableEnded).toBe(false);
  expect((await open()).socket.writableEnded).toBe(false);
  expect((await open()).socket.writableEnded).toBe(true);
});

it("honours a sender's request to close once its last chunk arrives", async () => {
  const { client, socket, closed } = await open("close");
  expect(socket.writableEnded).toBe(false);
  client.write("1\r\nx\r\n0\r\n\r\n");
  await closed;
  expect(socket.writableEnded).toBe(true);
});

it("finishes a partially read body even when the rest exceeds the Web stream buffer", async () => {
  const { client, request, socket } = await open("keep-alive", true);
  const ended = once(request, "end");
  client.write("40000\r\n");
  client.write(Buffer.alloc(0x40000));
  client.write("\r\n0\r\n\r\n");
  await ended;
  expect(socket.writableEnded).toBe(false);
});
