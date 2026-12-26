import http from "node:http";
import type { AddressInfo } from "node:net";
import { NoviError } from "@novi/core";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentRequest, checkedAgent, hostCheck, sendRequest } from "../src/http-agent.ts";
import { createConnectContext } from "../src/index.ts";

/** How every driver that speaks HTTP reaches its server, against a server of Node's own. */

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0).reverse()) close();
});

/** A server that answers as told, and a request to it over one connection. */
async function served(answer: http.RequestListener) {
  const asked: string[] = [];
  let connections = 0;
  const server = http.createServer((request, reply) => {
    asked.push(`${request.method} ${request.url}`);
    answer(request, reply);
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const agent = checkedAgent(
    { port, tls: "disable", size: 1, idleMs: 5000 },
    createConnectContext(),
  );
  open.push(() => {
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  const send = (extra: Partial<AgentRequest> = {}) =>
    sendRequest({
      agent,
      tls: "disable",
      host: "127.0.0.1",
      port,
      method: "GET",
      path: "/",
      headers: {},
      ...extra,
    });
  return { asked, port, send, connections: () => connections };
}

async function textOf(answer: http.IncomingMessage): Promise<string> {
  let text = "";
  for await (const piece of answer) text += String(piece);
  return text;
}

describe("a request", () => {
  it("is answered with whatever its server says, a body and its length sent along", async () => {
    const { send } = await served(async (request, reply) => {
      reply.writeHead(418).end(`${request.headers["content-length"]} ${await textOf(request)}`);
    });
    const answer = await send({ method: "POST", body: Buffer.from("é") });
    expect(answer.statusCode).toBe(418);
    expect(await textOf(answer)).toBe("2 é");
  });

  it.each([301, 302, 303, 307, 308])("follows no redirect (%i)", async (code) => {
    const { asked, port, send } = await served((_, reply) => {
      reply.writeHead(code, { Location: `http://127.0.0.1:${port}/elsewhere` }).end();
    });
    const answer = await send({ path: "/here" });
    expect(answer.statusCode).toBe(code);
    await textOf(answer);
    expect(asked).toEqual(["GET /here"]);
  });

  it("is not sent once it is aborted, and closes its connection where it is unanswered", async () => {
    const { asked, send } = await served(() => undefined);
    await expect(send({ signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(asked).toEqual([]);
    const controller = new AbortController();
    const sent = send({ signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(sent).rejects.toMatchObject({ name: "AbortError" });
  });

  it("closes an answer still arriving, and leaves the connection of one that has arrived", async () => {
    const { send, connections } = await served((request, reply) => {
      if (request.url === "/endless") reply.write("some");
      else reply.end("all");
    });
    const whole = new AbortController();
    expect(await textOf(await send({ signal: whole.signal }))).toBe("all");
    // Its connection is back in the pool, and may carry another request by now.
    whole.abort();
    expect(await textOf(await send())).toBe("all");
    expect(connections()).toBe(1);
    const cut = new AbortController();
    const answer = await send({ path: "/endless", signal: cut.signal });
    const read = textOf(answer);
    cut.abort();
    await expect(read).rejects.toThrow();
    expect(await textOf(await send())).toBe("all");
    expect(connections()).toBe(2);
  });

  it("ends where no answer begins in time, and leaves one that began", async () => {
    const { send } = await served((request, reply) => {
      if (request.url === "/silent") return;
      reply.write("begun, ");
      setTimeout(() => reply.end("and ended"), 200);
    });
    await expect(send({ path: "/silent", answerMs: 50 })).rejects.toMatchObject({
      code: "ETIMEDOUT",
    });
    expect(await textOf(await send({ answerMs: 100 }))).toBe("begun, and ended");
  });
});

describe("a host's check", () => {
  it("is made once, and again where it failed", async () => {
    const context = createConnectContext();
    let asked = 0;
    const check = hostCheck("127.0.0.1", 80, {
      resolveHost: (...given) => {
        asked += 1;
        if (asked === 1) return Promise.reject(new NoviError("forbidden", "Not from here."));
        return context.resolveHost(...given);
      },
    });
    await expect(check()).rejects.toMatchObject({ code: "forbidden" });
    await Promise.all([check(), check()]);
    await check();
    expect(asked).toBe(2);
  });

  it("is asked for each connection to a name, which no refusal lets through", async () => {
    const { asked, port } = await served((_, reply) => reply.end());
    const agent = checkedAgent(
      { port, tls: "disable", size: 1, idleMs: 5000 },
      {
        ...createConnectContext(),
        resolveHost: () => Promise.reject(new NoviError("forbidden", "Not from here.")),
      },
    );
    const sent = sendRequest({
      agent,
      tls: "disable",
      host: "localhost",
      port,
      method: "GET",
      path: "/",
      headers: { Authorization: "Bearer secret" },
    });
    await expect(sent).rejects.toMatchObject({ code: "forbidden" });
    expect(asked).toEqual([]);
  });
});
