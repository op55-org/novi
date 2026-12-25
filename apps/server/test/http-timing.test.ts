import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import type { ServerType } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MCP_BODIES_AT_ONCE } from "../src/agents/mcp.ts";
import { createHttpServer, HTTP_TIMING } from "../src/start.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import { createTestServer, ORIGIN, type TestServer } from "./support/server.ts";

/**
 * How long the HTTP server waits for a request to arrive, on a real
 * socket, as the security review's stalled bodies did: a body announced
 * and never sent holds its connection for the bound and no longer, on
 * every route, and one token holds at most a few such bodies at once.
 * Shorter bounds than the shipped ones, so the test does not wait half a
 * minute; the shipped ones are checked apart.
 */

const TIMING = { headersTimeout: 800, requestTimeout: 1_200, connectionsCheckingInterval: 100 };

let server: TestServer;
let http: ServerType;
let port = 0;
let secret = "";

beforeAll(async () => {
  server = await createTestServer();
  const admin = await server.setupAdmin();
  await turnOnAgents(admin);
  secret = (await makeToken(admin, [])).secret;
  http = createHttpServer(server.app.fetch, TIMING);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  port = (http.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => http?.close(resolve));
  await server?.stop();
});

/** A request whose body is announced and never finished: what the server said, and when it closed. */
function stall(
  path: string,
  headers: string,
  length = 1_000,
): Promise<{ ms: number; said: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = connect({ host: "127.0.0.1", port });
    let said = "";
    socket.on("data", (chunk) => {
      said += chunk.toString("utf8");
    });
    socket.on("close", () =>
      resolve({ ms: Date.now() - started, said: said.split("\r\n")[0] ?? "" }),
    );
    socket.on("error", () => undefined);
    socket.on("connect", () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${length}\r\n${headers}\r\n{"jsonrpc":`,
      );
    });
  });
}

/** What Node's own server goes by. */
const goesBy = (server: ServerType) => {
  if (!("requestTimeout" in server && "connectionsCheckingInterval" in server)) {
    throw new Error("Not an HTTP/1.1 server.");
  }
  const { headersTimeout, requestTimeout, connectionsCheckingInterval } = server;
  return { headersTimeout, requestTimeout, connectionsCheckingInterval };
};

describe("a body that never finishes", () => {
  it("has the bounds the server was given, and the shipped ones where it was given none", () => {
    // How long a refusal takes to come is the machine's; what the server waits for is this.
    expect(goesBy(http)).toEqual(TIMING);
    expect(goesBy(createHttpServer(server.app.fetch))).toEqual(HTTP_TIMING);
  });

  it("is answered 408 at the bound, on the endpoint with a live token and on the API", async () => {
    const logged = server.logs.lines.length;
    const [mcp, api] = await Promise.all([
      stall("/mcp", `Authorization: Bearer ${secret}\r\nMCP-Protocol-Version: 2025-11-25\r\n`),
      stall("/api/v1/auth/sign-in", `Origin: ${ORIGIN}\r\nX-Novi-Request: 1\r\n`),
    ]);
    for (const each of [mcp, api]) {
      expect(each.said).toBe("HTTP/1.1 408 Request Timeout");
      expect(each.ms).toBeGreaterThanOrEqual(TIMING.requestTimeout - 100);
    }
    // A request its client never finished is refused, never logged as the server's fault.
    const lines = server.logs.lines.slice(logged);
    expect(lines.filter((line) => line.level === "error")).toEqual([]);
    expect(
      lines.filter((line) => line.msg === "request").map((line) => [line.path, line.status]),
    ).toEqual(
      expect.arrayContaining([
        ["/mcp", 400],
        ["/api/v1/auth/sign-in", 400],
      ]),
    );
  });

  it("is held a few at a time for a token; the rest are refused at once", async () => {
    const extra = 3;
    const all = await Promise.all(
      Array.from({ length: MCP_BODIES_AT_ONCE + extra }, () =>
        stall("/mcp", `Authorization: Bearer ${secret}\r\nMCP-Protocol-Version: 2025-11-25\r\n`),
      ),
    );
    const refused = all.filter((each) => each.said === "HTTP/1.1 429 Too Many Requests");
    const held = all.filter((each) => each.said === "HTTP/1.1 408 Request Timeout");
    expect(refused).toHaveLength(extra);
    expect(held).toHaveLength(MCP_BODIES_AT_ONCE);
  });

  it("is bounded so as shipped: half a minute at most, checked each second", () => {
    expect(HTTP_TIMING.requestTimeout).toBeLessThanOrEqual(30_000);
    expect(HTTP_TIMING.headersTimeout).toBeLessThanOrEqual(HTTP_TIMING.requestTimeout);
    expect(HTTP_TIMING.connectionsCheckingInterval).toBeLessThanOrEqual(1_000);
  });
});
