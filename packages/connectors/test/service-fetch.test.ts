import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createConnectContext,
  createServiceFetch,
  parseLoopbackPlaces,
  prepareOutbound,
  retryAfterSeconds,
  SERVICE_CALLER,
} from "../src/index.ts";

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

describe("the places NOVI_SYNC_LOOPBACK_HTTP opens", () => {
  const { resolveHost } = createConnectContext();
  /** Whether plain http to `url` is sent with `setting` as the operator's list; nothing is sent. */
  const opens = (setting: string, url: string) =>
    prepareOutbound(url, {
      caller: SERVICE_CALLER,
      resolveHost,
      loopbackHttp: parseLoopbackPlaces(setting),
    }).then(
      () => true,
      () => false,
    );

  it.each([
    ["[::ffff:127.0.0.1]:3241", "http://[::ffff:127.0.0.1]:3241/", true],
    ["[::ffff:127.0.0.1]:3241", "http://[::ffff:7f00:1]:3241/", true],
    ["[::ffff:127.0.0.1]:3241", "http://127.0.0.1:3241/", true],
    ["127.0.0.1:3241", "http://[::ffff:127.0.0.1]:3241/", true],
    ["[::ffff:127.0.0.1]:3241", "http://127.0.0.1:3242/", false],
    ["[::ffff:127.0.0.1]:3241", "http://localhost:3241/", false],
    ["[0:0:0:0:0:0:0:1]:9000", "http://[::1]:9000/", true],
    ["[0:0:0:0:0:0:0:1]:9000", "http://[0::1]:9000/", true],
    ["[::1]:9000", "http://[0:0:0:0:0:0:0:1]:9000/", true],
    ["[::1]:9000", "http://127.0.0.1:9000/", false],
    ["127.1:3241", "http://127.0.0.1:3241/", true],
    ["127.0.0.1:3241", "http://2130706433:3241/", true],
    ["LOCALHOST:8080", "http://localhost:8080/", true],
    ["localhost:8080", "http://127.0.0.1:8080/", false],
  ])("read as %s, opens %s: %s", async (setting, url, expected) => {
    expect(await opens(setting, url)).toBe(expected);
  });

  it.each([
    "[::1]",
    "::1:9000",
    "127.0.0.1",
    "127.0.0.1:0",
    "127.0.0.1:65536",
    "127.0.0.1: 3241",
    "example.com:80",
    "[::ffff:10.0.0.1]:80",
    "user@127.0.0.1:80",
    "127.0.0.1:80/path",
    "[::1%25lo0]:9000",
  ])("refuses %s at start, saying what it wants", (setting) => {
    expect(() => parseLoopbackPlaces(setting)).toThrow(
      `"${setting}" is not a loopback address or localhost with a port, such as 127.0.0.1:3241.`,
    );
  });

  it("keeps each place as a URL writes it, to show the operator what it opens", () => {
    expect(parseLoopbackPlaces("[0:0:0:0:0:0:0:1]:9000, 127.1:3241, LOCALHOST:80")).toEqual([
      { host: "::1", port: 9000 },
      { host: "127.0.0.1", port: 3241 },
      { host: "localhost", port: 80 },
    ]);
  });
});

describe("requests to a service", () => {
  it("reach a private or loopback address only where the operator names it or opens a port on this machine, and http only there", async () => {
    handlers.set("/ok", (_request, response) => response.end("fine"));
    const port = Number(new URL(base).port);
    const anyHost = createServiceFetch(createConnectContext());
    await expect(anyHost(`${base}/ok`, { signal: signal() })).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("private network"),
    });
    // Opening one port on this machine opens that port, and no other place.
    const onThisMachine = createServiceFetch(createConnectContext(), {
      loopbackHttp: [{ host: "127.0.0.1", port }],
    });
    await expect(onThisMachine(`${base}/ok`, { signal: signal() })).resolves.toMatchObject({
      text: "fine",
    });
    for (const elsewhere of [
      `http://127.0.0.1:${port + 1}/ok`,
      `http://localhost:${port}/ok`,
      `https://127.0.0.2:${port}/ok`,
      "https://10.1.2.3/ok",
    ]) {
      await expect(onThisMachine(elsewhere, { signal: signal() })).rejects.toMatchObject({
        code: "forbidden",
      });
    }
    const noHttp = createServiceFetch(loopback);
    await expect(noHttp(`${base}/ok`, { signal: signal() })).rejects.toThrow(/https only/);
    const allowed = createServiceFetch(loopback, { loopbackHttp: "any" });
    await expect(allowed(`${base}/ok`, { signal: signal() })).resolves.toMatchObject({
      status: 200,
      text: "fine",
    });
    const metadata = createServiceFetch(createConnectContext({ allowedHosts: ["169.254.0.0/16"] }));
    await expect(
      metadata("https://169.254.169.254/latest", { signal: signal() }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("never reach this machine by a name, and never say what a name resolved to", async () => {
    const port = Number(new URL(base).port);
    const resolvingTo = (address: string) =>
      createConnectContext({
        allowedHosts: ["internal.example", "127.0.0.1", "10.0.0.0/8"],
        lookup: async () => [{ address, family: 4 }],
      });
    // Named in the host rules and opened, yet a name that leads here is refused.
    const here = createServiceFetch(resolvingTo("127.0.0.1"), {
      loopbackHttp: [{ host: "127.0.0.1", port }],
    });
    for (const target of [
      `http://internal.example:${port}/ok`,
      `https://internal.example:${port}/ok`,
    ]) {
      await expect(here(target, { signal: signal() })).rejects.toThrow(/leads to this machine/);
    }
    const quiet = createServiceFetch(
      createConnectContext({ lookup: async () => [{ address: "10.20.30.40", family: 4 }] }),
    );
    const refused = await quiet("https://db.corp.example/ok", { signal: signal() }).catch(
      (error: unknown) => error as Error,
    );
    expect(refused).toMatchObject({ code: "forbidden" });
    expect((refused as Error).message).not.toContain("10.20.30.40");
    const metadata = createServiceFetch(
      createConnectContext({ lookup: async () => [{ address: "169.254.169.254", family: 4 }] }),
    );
    const never = await metadata("https://metadata.example/ok", { signal: signal() }).catch(
      (error: unknown) => error as Error,
    );
    expect((never as Error).message).toMatch(/leads to a link-local address/);
    expect((never as Error).message).not.toContain("169.254");
  });

  it("fails a compressed answer cut off part way at once, without waiting out its time", async () => {
    const zipped = gzipSync(JSON.stringify({ value: "z".repeat(200_000) }));
    handlers.set("/cut", (request, response) => {
      response.writeHead(200, {
        "content-encoding": "gzip",
        "content-length": String(zipped.length),
      });
      response.write(zipped.subarray(0, Math.floor(zipped.length / 2)), () =>
        request.socket.destroy(),
      );
    });
    const fetch = createServiceFetch(loopback, { loopbackHttp: "any", timeoutMs: 600_000 });
    await expect(fetch(`${base}/cut`, { signal: signal() })).rejects.toThrow(
      /The connection to 127.0.0.1 broke/,
    );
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
    const fetch = createServiceFetch(loopback, { loopbackHttp: "any" });
    await expect(fetch(`${base}/away`, { signal: signal() })).rejects.toThrow(/redirect/);
    await expect(fetch(`${base}/big`, { signal: signal(), maxBytes: 1000 })).rejects.toThrow(
      /sent more than Novi reads/,
    );
    const zipped = await fetch(`${base}/zipped`, { signal: signal() });
    expect(JSON.parse(zipped.text).value).toHaveLength(20_000);
    await expect(fetch(`${base}/zipped`, { signal: signal(), maxBytes: 5000 })).rejects.toThrow(
      /sent more than Novi reads/,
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
      loopbackHttp: "any",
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

  it("waits for an answer the kind says is a refusal in the service's own words, as for a 429", async () => {
    let calls = 0;
    handlers.set("/throttled", (_request, response) => {
      calls++;
      // DynamoDB's throttling: a 400 naming it in the body, without a Retry-After.
      if (calls < 3) {
        response.writeHead(400).end('{"__type":"#ProvisionedThroughputExceededException"}');
      } else response.end("{}");
    });
    const time = fakeTime();
    const fetch = createServiceFetch(loopback, {
      loopbackHttp: "any",
      sleep: time.sleep,
      now: time.now,
    });
    const waitFor = (answer: { status: number; text: string }) =>
      answer.status === 400 && answer.text.includes("Throughput") ? ("allowance" as const) : null;
    expect((await fetch(`${base}/throttled`, { signal: signal(), waitFor })).text).toBe("{}");
    expect(time.waits).toEqual([5000, 10000]);
    // Without the kind's word, a 400 is the kind's to explain.
    calls = 0;
    expect((await fetch(`${base}/throttled`, { signal: signal() })).status).toBe(400);
    // Refused for longer than the sync waits in place: it stops, to go on later.
    handlers.set("/always", (_request, response) =>
      response.writeHead(400).end('{"__type":"#ProvisionedThroughputExceededException"}'),
    );
    await expect(fetch(`${base}/always`, { signal: signal(), waitFor })).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringContaining("used its allowance"),
    });
  });

  it("holds a wait the service names to a day, however long it asks for", async () => {
    handlers.set("/forever", (_request, response) =>
      response.writeHead(429, { "retry-after": "99999999999" }).end(),
    );
    handlers.set("/ok", (_request, response) => response.end("fine"));
    const time = fakeTime();
    const fetch = createServiceFetch(loopback, {
      loopbackHttp: "any",
      sleep: time.sleep,
      now: time.now,
    });
    await expect(fetch(`${base}/forever`, { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      details: { retryAfterSeconds: 86_400 },
    });
    // The next request waits that day, not the years asked for: a day on, it is sent.
    await expect(fetch(`${base}/ok`, { signal: signal() })).rejects.toMatchObject({
      details: { retryAfterSeconds: 86_400 },
    });
    await time.sleep(86_400_000);
    await expect(fetch(`${base}/ok`, { signal: signal() })).resolves.toMatchObject({
      text: "fine",
    });
  });

  it("spaces requests when the service says its allowance is nearly used", async () => {
    handlers.set("/low", (_request, response) =>
      response.writeHead(200, { "x-ratelimit-limit": "200", "x-ratelimit-remaining": "5" }).end(),
    );
    const time = fakeTime();
    const fetch = createServiceFetch(loopback, {
      loopbackHttp: "any",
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

it("limits a service's error separately from a page, after decompression", async () => {
  const fetch = createServiceFetch(loopback, { loopbackHttp: "any" });
  handlers.set("/huge-error", (_request, response) => {
    response.writeHead(400, { "content-encoding": "gzip" }).end(gzipSync("bad ".repeat(100_000)));
  });
  const answer = await fetch(`${base}/huge-error`, { signal: signal() });
  expect(answer.status).toBe(400);
  expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(16 * 1024);
  expect(answer.text).toMatch(/cut.*400000 bytes/);
});
