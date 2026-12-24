import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { type AddressInfo, createServer as createSocketServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createConnectContext,
  type OutboundError,
  type OutboundTarget,
  openOutbound,
  prepareOutbound,
  STORAGE_CALLER,
} from "../src/index.ts";
import { type TestCertificate, testCertificate } from "./support/certificates.ts";

/**
 * An answer read as it arrives (`openOutbound`), and what the storage a
 * data source's results arrive by may be (`STORAGE_CALLER`). The storage is
 * a server on this machine whose certificate is its own authority.
 */

/** A name no resolver knows, which the certificate is for. */
const STORAGE = "storage.novi-test.invalid";
/** What no error may hold of a link: its path, and the signature in its query. */
const PATH = "results-of-a-question";
const SIGNATURE = "do-not-show-this-signature";

let certificate: TestCertificate;
let server: ReturnType<typeof createServer>;
let port = 0;
let answer: (request: IncomingMessage, response: ServerResponse) => void = () => undefined;
const seen: { url: string; host: string; name: string }[] = [];
/** The connection the last request came by, under its encryption. */
let connection: Socket | undefined;

beforeAll(async () => {
  certificate = testCertificate(["IP:127.0.0.1", `DNS:${STORAGE}`]);
  server = createServer(certificate, (request, response) => {
    seen.push({
      url: request.url ?? "",
      host: request.headers.host ?? "",
      name: String((request.socket as TLSSocket).servername),
    });
    answer(request, response);
  });
  server.on("connection", (socket: Socket) => {
    connection = socket;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
beforeEach(() => {
  seen.length = 0;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const linkTo = (origin: string): string => `${origin}/${PATH}?X-Signature=${SIGNATURE}`;

/** Checks a link as a storage's, for an operator who allows `allowedHosts`; every name leads to `address`. */
function prepare(link: string, allowedHosts: string[], address = "52.216.8.8") {
  const { resolveHost } = createConnectContext({
    allowedHosts,
    lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
  });
  return prepareOutbound(link, { caller: STORAGE_CALLER, resolveHost, loopbackHttp: [] });
}

const onThisMachine = (): Promise<OutboundTarget> =>
  prepare(linkTo(`https://127.0.0.1:${port}`), ["127.0.0.1"]);

const open = async (
  send: Partial<Parameters<typeof openOutbound>[1]> = {},
  target?: OutboundTarget,
) =>
  openOutbound(target ?? (await onThisMachine()), {
    signal: new AbortController().signal,
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
    ca: certificate.cert,
    ...send,
  });

const readAll = async (body: AsyncIterable<unknown>): Promise<string> => {
  let text = "";
  for await (const piece of body) text += String(piece);
  return text;
};

/** Opens the storage's answer and reads all of it. */
const read = async (send?: Parameters<typeof open>[0], target?: OutboundTarget) =>
  readAll((await open(send, target)).body);

/** What the work was refused or ended with. */
async function failure(work: Promise<unknown>): Promise<OutboundError> {
  try {
    await work;
  } catch (error) {
    return error as OutboundError;
  }
  throw new Error("Expected a refusal.");
}
const problem = async (work: Promise<unknown>) => (await failure(work)).problem;

describe("the storage a link may name", () => {
  const LISTED = "https://results.example";
  it.each<[string, string, string[], string, string]>([
    ["a public address", LISTED, [], "52.216.8.8", "52.216.8.8"],
    ["plain http", "http://results.example", [], "52.216.8.8", "insecure"],
    ["plain http on this machine", "http://127.0.0.1", ["127.0.0.1"], "", "insecure"],
    ["a file", "file:///etc/passwd", [], "", "insecure"],
    ["a host the operator's list leaves out", LISTED, ["db.example"], "52.216.8.8", "refused"],
    ["a host on the operator's list", LISTED, [".example"], "52.216.8.8", "52.216.8.8"],
    ["a name that leads to a private network", LISTED, [], "10.1.2.3", "refused"],
    ["the same, its name listed", LISTED, ["results.example"], "10.1.2.3", "10.1.2.3"],
    ["the same, its network listed", LISTED, ["10.0.0.0/8"], "10.1.2.3", "10.1.2.3"],
    ["a private address", "https://10.1.2.3", [], "", "refused"],
    ["this machine", "https://127.0.0.1", [], "", "refused"],
    ["this machine, listed as written", "https://127.0.0.1", ["127.0.0.1"], "", "127.0.0.1"],
    ["a listed name that leads here", LISTED, ["results.example"], "127.0.0.1", "refused"],
    ["cloud metadata", "https://169.254.169.254", ["169.254.0.0/16"], "", "refused"],
    ["it in IPv6", "https://[::ffff:169.254.169.254]", ["169.254.0.0/16"], "", "refused"],
    ["a listed name of it", LISTED, ["results.example"], "169.254.169.254", "refused"],
  ])("is held to the operator's rules: %s", async (_, origin, allowed, address, expected) => {
    const checked = await prepare(linkTo(origin), allowed, address || undefined).then(
      (target) => target.checked.address,
      (error: OutboundError) => error.problem,
    );
    expect(checked).toBe(expected);
  });

  it("is looked up once: the address checked is the one connected to", async () => {
    // A name that leads elsewhere the second time it is asked for.
    const addresses = ["52.216.8.8", "127.0.0.1"];
    let lookups = 0;
    const { resolveHost } = createConnectContext({
      lookup: async () => [{ address: addresses[lookups++] ?? "127.0.0.1", family: 4 }],
    });
    const rules = { caller: STORAGE_CALLER, resolveHost, loopbackHttp: [] };
    const target = await prepareOutbound(linkTo(`https://${STORAGE}:${port}`), rules);
    expect(target.checked.address).toBe("52.216.8.8");
    expect(lookups).toBe(1);

    // The request goes to `checked` whatever the name says, which no resolver knows, and the
    // certificate is still held to the name.
    answer = (_request, response) => response.end("rows");
    const checked = { address: "127.0.0.1", family: 4 as const };
    expect(await read({}, { ...target, checked })).toBe("rows");
    expect(seen).toEqual([
      {
        url: `/${PATH}?X-Signature=${SIGNATURE}`,
        host: `${STORAGE}:${port}`,
        name: STORAGE,
      },
    ]);
    expect(lookups).toBe(1);
    const other = {
      url: new URL(`https://other.novi-test.invalid:${port}/`),
      host: "other.novi-test.invalid",
      checked,
    };
    expect(await problem(open({}, other))).toBe("unreachable");
  });
});

describe("an answer read as it arrives", () => {
  it("begins before the rest is sent", async () => {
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

  it.each([301, 302, 303, 307, 308])("follows no redirect (%i)", async (status) => {
    answer = (_request, response) => {
      response.writeHead(status, { Location: `https://127.0.0.1:${port}/elsewhere` }).end();
    };
    expect(await problem(open())).toBe("redirect");
    expect(seen).toHaveLength(1);
  });

  it("is bounded in size, by what it says and by what arrives", async () => {
    const service = { closed: Promise.resolve() };
    const sends = (bytes: number, says: boolean) => {
      answer = (_request, response) => {
        service.closed = new Promise((resolve) => response.once("close", () => resolve()));
        response.writeHead(200, says ? { "Content-Length": String(bytes) } : {});
        // In two pieces, the last one byte.
        response.write("x".repeat(bytes - 1), () => response.end("x"));
      };
    };
    sends(1000, true);
    expect(await read({ maxBytes: 1000 })).toHaveLength(1000);
    // Refused before any of it is handed over.
    expect(await problem(open({ maxBytes: 999 }))).toBe("too-large");
    await service.closed;
    sends(1000, false);
    expect(await read({ maxBytes: 1000 })).toHaveLength(1000);
    expect(await problem(read({ maxBytes: 999 }))).toBe("too-large");
    await service.closed;
  });

  it("is bounded in time: until it begins by its limit, and after that by its signal", async () => {
    answer = () => undefined;
    expect(await problem(open({ timeoutMs: 50 }))).toBe("timeout");

    // One that stops half way ends when the caller's time does, and its connection with it.
    const closed = new Promise<void>((resolve) => {
      answer = (_request, response) => {
        response.once("close", () => resolve());
        response.writeHead(200).write("first");
      };
    });
    const time = new AbortController();
    const { body } = await open({ timeoutMs: 1000, signal: time.signal });
    const reading = (async () => {
      for await (const _ of body) time.abort();
    })();
    expect(await problem(reading)).toBe("stopped");
    await closed;
  });

  it("is stopped by its signal before it begins, and not sent where it was stopped already", async () => {
    const stop = new AbortController();
    answer = () => stop.abort();
    expect(await problem(open({ signal: stop.signal }))).toBe("stopped");
    expect(await problem(open({ signal: stop.signal }))).toBe("stopped");
    expect(seen).toHaveLength(1);
  });

  it("closes the connection of an answer its reader is done with", async () => {
    const closed = new Promise<void>((resolve) => {
      answer = (_request, response) => {
        response.once("close", () => resolve());
        response.writeHead(200).write("first");
      };
    });
    const { body } = await open();
    body.destroy();
    await closed;
  });

  it.each(["ends early", "is reset"])("fails its reader where the connection %s", async (how) => {
    answer = (_request, response) => {
      response.writeHead(200, { "Content-Length": "100" });
      response.write("first", () => {
        if (how === "is reset") connection?.resetAndDestroy();
        else response.destroy();
      });
    };
    expect(await failure(read())).toMatchObject({
      problem: "unreachable",
      message: "The connection to 127.0.0.1 broke.",
    });
  });

  it("trusts the authority it is given beside the usual ones, and no other certificate", async () => {
    answer = (_request, response) => response.end();
    expect(await problem(open({ ca: undefined }))).toBe("unreachable");
    expect((await open()).status).toBe(200);
  });

  it("trusts what the server's operator added to Node's authorities, whatever is given beside", async () => {
    answer = (_request, response) => response.end();
    const other = testCertificate(["IP:127.0.0.1"], "novi-other");
    const folder = await mkdtemp(join(tmpdir(), "novi-authorities-"));
    /** What a process of its own gets of the storage, given `ca`, where `extra` is in the operator's file. */
    const opened = async (ca: string, extra?: string) => {
      const file = join(folder, "extra.pem");
      if (extra !== undefined) await writeFile(file, extra);
      const { NODE_EXTRA_CA_CERTS: _, ...env } = process.env;
      return new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [fileURLToPath(new URL("./support/outbound-child.ts", import.meta.url))],
          { env: { ...env, ...(extra === undefined ? {} : { NODE_EXTRA_CA_CERTS: file }) } },
          (error, said) => (error === null ? resolve(said.trim()) : reject(error)),
        );
        child.stdin?.end(JSON.stringify({ url: `https://127.0.0.1:${port}/`, ca }));
      });
    };
    try {
      expect(await opened(other.cert, certificate.cert)).toBe("200");
      // The authority given is trusted beside the file's.
      expect(await opened(certificate.cert, other.cert)).toBe("200");
      // Neither knows this one.
      expect(await opened(other.cert)).toBe("unreachable");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 30_000);
});

it("shows nothing of a link in an error, however it fails", async () => {
  const errors: [string, OutboundError][] = [];
  const add = async (work: Promise<unknown>) => {
    const error = await failure(work);
    errors.push([error.problem, error]);
  };
  await add(prepare(linkTo("https://results.example:no-port"), []));
  await add(prepare(linkTo("http://results.example"), []));
  await add(prepare(linkTo("file://"), []));
  await add(prepare(linkTo("https://10.1.2.3"), []));
  await add(prepare(linkTo("https://results.example"), ["db.example"]));
  await add(prepare(linkTo("https://results.example"), [], "127.0.0.1"));

  // A port nothing listens at.
  const unused = createSocketServer();
  await new Promise<void>((resolve) => unused.listen(0, "127.0.0.1", resolve));
  const free = (unused.address() as AddressInfo).port;
  await new Promise<void>((resolve) => unused.close(() => resolve()));
  await add(open({}, await prepare(linkTo(`https://127.0.0.1:${free}`), ["127.0.0.1"])));

  answer = () => undefined;
  await add(open({ timeoutMs: 50 }));
  answer = (_request, response) => response.writeHead(302, { Location: linkTo("https://a") }).end();
  await add(open());
  answer = (_request, response) => response.end("rows");
  await add(open({ ca: undefined }));
  await add(open({ maxBytes: 1 }));
  answer = (_request, response) => {
    response.writeHead(200, { "Content-Length": "100" });
    response.write("first", () => response.destroy());
  };
  await add(read());
  const stop = new AbortController();
  answer = () => stop.abort();
  await add(open({ signal: stop.signal }));

  expect(new Set(errors.map(([each]) => each))).toEqual(
    new Set(["unreachable", "insecure", "refused", "timeout", "redirect", "too-large", "stopped"]),
  );
  for (const [each, error] of errors) {
    // Everything a log could write of it: its message, its stack, its fields, and its causes.
    const all = `${inspect(error, { depth: 10, showHidden: true })} ${JSON.stringify(error)}`;
    expect(all, each).not.toContain(SIGNATURE);
    expect(all, each).not.toContain(PATH);
  }
});
