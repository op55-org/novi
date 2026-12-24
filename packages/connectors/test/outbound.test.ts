import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createConnectContext,
  type OutboundError,
  openOutbound,
  prepareOutbound,
  STORAGE_CALLER,
} from "../src/index.ts";
import { type TestCertificate, testCertificate } from "./support/certificates.ts";

/**
 * An answer read as it arrives (`openOutbound`), from a server on this
 * machine whose certificate is its own authority, reached as the storage a
 * data source's results arrive by is.
 */

let certificate: TestCertificate;
let server: ReturnType<typeof createServer>;
let base = "";
let answer: (request: IncomingMessage, response: ServerResponse) => void = () => undefined;

beforeAll(async () => {
  certificate = testCertificate(["IP:127.0.0.1"]);
  server = createServer(certificate, (request, response) => answer(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const target = (url = base, allowedHosts: string[] = ["127.0.0.1"]) =>
  prepareOutbound(url, {
    caller: STORAGE_CALLER,
    resolveHost: createConnectContext({ allowedHosts }).resolveHost,
    loopbackHttp: [],
  });

const open = async (send: Partial<Parameters<typeof openOutbound>[1]> = {}) =>
  openOutbound(await target(), { timeoutMs: 5000, ca: certificate.cert, ...send });

/** Why the work was refused. */
async function problem(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as OutboundError).problem;
  }
  throw new Error("Expected a refusal.");
}

describe("an answer read as it arrives", () => {
  it("begins before the rest is sent, which waits for its reader", async () => {
    let finish = () => {};
    answer = (_request, response) => {
      response.writeHead(200, { "X-Rows": "2" });
      response.write("first");
      finish = () => response.end("last");
    };
    const { status, headers, body } = await open();
    expect(status).toBe(200);
    expect(headers["x-rows"]).toEqual(["2"]);
    const pieces: string[] = [];
    for await (const piece of body) {
      pieces.push(String(piece));
      finish();
    }
    expect(pieces.join("")).toBe("firstlast");
  });

  it("follows no redirect, and waits no longer than its limit for an answer to begin", async () => {
    answer = (_request, response) => {
      response.writeHead(302, { Location: "https://elsewhere.example/" }).end();
    };
    expect(await problem(open())).toBe("redirect");
    answer = () => undefined;
    expect(await problem(open({ timeoutMs: 50 }))).toBe("timeout");
  });

  it("is stopped by its signal before and after it begins", async () => {
    const before = new AbortController();
    answer = () => before.abort();
    expect(await problem(open({ signal: before.signal }))).toBe("stopped");

    const after = new AbortController();
    const closed = new Promise<void>((resolve) => {
      answer = (_request, response) => {
        response.once("close", () => resolve());
        response.writeHead(200).write("first");
      };
    });
    const { body } = await open({ signal: after.signal });
    const reading = (async () => {
      for await (const _ of body) after.abort();
    })();
    expect(await problem(reading)).toBe("stopped");
    await closed;
  });

  it("fails its reader where the connection breaks before the end", async () => {
    answer = (_request, response) => {
      response.writeHead(200, { "Content-Length": "100" });
      response.write("first", () => response.destroy());
    };
    const { body } = await open();
    await expect(
      (async () => {
        for await (const _ of body) {
          // Read what there is.
        }
      })(),
    ).rejects.toThrow();
  });

  it("trusts the authority it is given beside the usual ones, and no other certificate", async () => {
    answer = (_request, response) => response.end();
    expect(await problem(open({ ca: undefined }))).toBe("unreachable");
    expect((await open()).status).toBe(200);
  });
});

describe("the storage a data source's results arrive by", () => {
  it("is reached over https, and on a private network only where the operator names it", async () => {
    expect(await problem(target("http://127.0.0.1/"))).toBe("insecure");
    expect(await problem(target(base, []))).toBe("refused");
    expect(await problem(target("https://10.1.2.3/", []))).toBe("refused");
    expect((await target("https://10.1.2.3/", ["10.0.0.0/8"])).checked.address).toBe("10.1.2.3");
  });
});
