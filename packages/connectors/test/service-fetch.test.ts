import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConnectContext, createServiceFetch, retryAfterSeconds } from "../src/index.ts";

/** A local service whose answer the test sets per path. */
let server: Server;
let base = "";
const handlers = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>();
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push(request.url ?? "");
    const handler = handlers.get(new URL(request.url ?? "/", "http://x").pathname);
    if (handler) handler(request, response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Waits that pass at once, recorded. */
function fakeTime() {
  let now = 1_000_000;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    sleep: async (ms: number) => {
      waits.push(ms);
      now += ms;
    },
  };
}

const loopback = createConnectContext({ allowedHosts: ["127.0.0.1"] });
const signal = () => new AbortController().signal;

describe("requests to a service", () => {
  it("reach a private or loopback address only where the operator names it or allows a service on this machine, and http only to loopback when allowed", async () => {
    handlers.set("/ok", (_request, response) => response.end("fine"));
    const anyHost = createServiceFetch(createConnectContext());
    await expect(anyHost(`${base}/ok`, { signal: signal() })).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("private network"),
    });
    // Allowing a service on this machine allows loopback, and no other private address.
    const onThisMachine = createServiceFetch(createConnectContext(), { loopbackHttp: true });
    await expect(onThisMachine(`${base}/ok`, { signal: signal() })).resolves.toMatchObject({
      text: "fine",
    });
    await expect(onThisMachine("https://10.1.2.3/ok", { signal: signal() })).rejects.toMatchObject({
      code: "forbidden",
    });
    const noHttp = createServiceFetch(loopback);
    await expect(noHttp(`${base}/ok`, { signal: signal() })).rejects.toThrow(/https only/);
    const allowed = createServiceFetch(loopback, { loopbackHttp: true });
    await expect(allowed(`${base}/ok`, { signal: signal() })).resolves.toMatchObject({
      status: 200,
      text: "fine",
    });
    const metadata = createServiceFetch(createConnectContext({ allowedHosts: ["169.254.0.0/16"] }));
    await expect(
      metadata("https://169.254.169.254/latest", { signal: signal() }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("never follows a redirect, and bounds what it reads", async () => {
    handlers.set("/away", (_request, response) =>
      response.writeHead(302, { location: "http://169.254.169.254/" }).end(),
    );
    handlers.set("/big", (_request, response) => response.end("x".repeat(5000)));
    handlers.set("/zipped", (_request, response) =>
      response
        .writeHead(200, { "content-encoding": "gzip" })
        .end(gzipSync(JSON.stringify({ value: "y".repeat(20_000) }))),
    );
    const fetch = createServiceFetch(loopback, { loopbackHttp: true });
    await expect(fetch(`${base}/away`, { signal: signal() })).rejects.toThrow(/redirect/);
    await expect(fetch(`${base}/big`, { signal: signal(), maxBytes: 1000 })).rejects.toThrow(
      /larger than Novi reads/,
    );
    const zipped = await fetch(`${base}/zipped`, { signal: signal() });
    expect(JSON.parse(zipped.text).value).toHaveLength(20_000);
    await expect(fetch(`${base}/zipped`, { signal: signal(), maxBytes: 5000 })).rejects.toThrow(
      /larger than Novi reads/,
    );
  });

  it("waits as the service asks, sends again after a refusal, and reports a long wait as throttling", async () => {
    let calls = 0;
    handlers.set("/busy", (_request, response) => {
      calls++;
      if (calls === 1) response.writeHead(429, { "retry-after": "3" }).end();
      else response.writeHead(200, { "retry-after": "2" }).end("done");
    });
    const time = fakeTime();
    const fetch = createServiceFetch(loopback, {
      loopbackHttp: true,
      sleep: time.sleep,
      now: time.now,
    });
    expect((await fetch(`${base}/busy`, { signal: signal() })).text).toBe("done");
    expect(time.waits).toEqual([3000]);
    // The answer that came back asked for two seconds before the next request.
    await fetch(`${base}/ok`, { signal: signal() });
    expect(time.waits).toEqual([3000, 2000]);

    handlers.set("/blocked", (_request, response) =>
      response.writeHead(429, { "retry-after": "600" }).end(),
    );
    await expect(fetch(`${base}/blocked`, { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      details: { retryAfterSeconds: 600 },
    });
  });

  it("spaces requests when the service says its allowance is nearly used", async () => {
    handlers.set("/low", (_request, response) =>
      response.writeHead(200, { "x-ratelimit-limit": "200", "x-ratelimit-remaining": "5" }).end(),
    );
    const time = fakeTime();
    const fetch = createServiceFetch(loopback, {
      loopbackHttp: true,
      sleep: time.sleep,
      now: time.now,
    });
    await fetch(`${base}/low`, { signal: signal() });
    await fetch(`${base}/ok`, { signal: signal() });
    expect(time.waits).toEqual([1000]);
  });

  it("reads Retry-After as seconds or a date", () => {
    expect(retryAfterSeconds("120", 0)).toBe(120);
    expect(retryAfterSeconds(new Date(30_000).toUTCString(), 0)).toBe(30);
    expect(retryAfterSeconds("soon", 0)).toBeNull();
    expect(retryAfterSeconds(undefined, 0)).toBeNull();
  });
});
