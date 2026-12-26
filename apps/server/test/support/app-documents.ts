import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import type { TestServerOptions } from "./server.ts";

/**
 * The web server apps' documents are at, on this machine: `https`, with a
 * certificate this process trusts from then on, so that a document is read
 * as it is over the internet but for the address it is at.
 */

/** What is at a path: a document sent as JSON, or an answer of the test's own. */
export type AtPath =
  | Record<string, unknown>
  | unknown[]
  | ((request: IncomingMessage, response: ServerResponse) => void);

export interface DocumentSite {
  /** Lets a test server read here, and nowhere else on this machine. */
  options: NonNullable<TestServerOptions["appDocuments"]>;
  /** The address of a path here. */
  at(path: string): string;
  /** Puts something at a path, in place of what was there; returns its address. */
  put(path: string, what: AtPath): string;
  /** Puts an app's document at a path, sound but for `change`; returns its address. */
  app(path: string, change?: Record<string, unknown>, headers?: Record<string, string>): string;
  /** Every request that came, in order. */
  requests: { path: string; headers: IncomingMessage["headers"] }[];
  stop(): Promise<void>;
}

/** Starts one, on a port of its own. */
export async function documentSite(redirectUris: string[]): Promise<DocumentSite> {
  const { key, cert } = certificate();
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), cert]);
  const paths = new Map<string, AtPath>();
  const requests: DocumentSite["requests"] = [];
  const server = createServer({ key, cert }, (request, response) => {
    const path = request.url ?? "";
    requests.push({ path, headers: request.headers });
    const what = paths.get(path);
    if (what === undefined) {
      response.writeHead(404).end();
    } else if (typeof what === "function") {
      what(request, response);
    } else {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(what));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const at = (path: string) => `https://127.0.0.1:${port}${path}`;
  const put = (path: string, what: AtPath) => {
    paths.set(path, what);
    return at(path);
  };
  return {
    options: { loopback: [{ host: "127.0.0.1", port }] },
    at,
    put,
    app: (path, change = {}, headers = {}) => {
      const document = {
        client_id: at(path),
        client_name: "Claude",
        client_uri: "https://app.example",
        logo_uri: at("/logo.png"),
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...change,
      };
      return put(path, (_, response) => {
        response
          .writeHead(200, { "content-type": "application/json", ...headers })
          .end(JSON.stringify(document));
      });
    },
    requests,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A key and a certificate for `127.0.0.1`, signed by itself, good for a day. */
function certificate(): { key: string; cert: string } {
  const folder = mkdtempSync(join(tmpdir(), "novi-documents-"));
  try {
    const [key, cert] = [join(folder, "key"), join(folder, "cert")];
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
        ...["-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
