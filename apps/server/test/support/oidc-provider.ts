import {
  createHash,
  createHmac,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * An OpenID Connect provider of Novi's own, for tests and walkthroughs, as
 * strict as a real one: discovery, an authorization endpoint, a token
 * endpoint that checks the PKCE verifier, the client's secret, and the
 * redirect address and refuses a code used twice, published keys, and user
 * information. It listens on a loopback port of its own over plain http.
 *
 * Who signs in is chosen by `approveAs` (tests) or, when nobody is chosen,
 * on a page that lists the provider's people (walkthroughs). `misbehave`
 * makes it answer as a broken or hostile provider would.
 */

export interface TestPerson {
  sub: string;
  /**
   * Every other claim it gives: email, email_verified, name, groups, ... A
   * value made with `JSON.rawJSON` is written as it is, such as a number no
   * double holds.
   */
  claims: Record<string, unknown>;
  /** Claims only user information gives, not the ID token. */
  userinfo?: Record<string, unknown>;
}

export interface TestClientRegistration {
  clientId: string;
  /** Null for a public client, which proves itself with PKCE alone. */
  clientSecret: string | null;
  redirectUris: string[];
}

/** Ways to answer wrongly; each is off until set. */
export interface Misbehaviour {
  /** Discovery names this issuer instead of its own. */
  discoveryIssuer?: string;
  /** Discovery answers with a redirect here. */
  discoveryRedirect?: string;
  /** Discovery answers after this many milliseconds. */
  discoveryDelayMs?: number;
  /** Discovery's answer never ends: it writes forever. */
  discoveryEndless?: boolean;
  /** Discovery publishes no keys address. */
  noJwksUri?: boolean;
  /** The keys document holds no keys. */
  emptyKeys?: boolean;
  /** The authorization endpoint answers with this error instead of a code. */
  authorizeError?: string;
  /** The `iss` it adds to the authorization response: another's, or none. */
  responseIss?: "other" | "none";
  /** The token endpoint answers with this OAuth error. */
  tokenError?: string;
  /** The ID token's nonce instead of the one asked for. */
  nonce?: string;
  /** The ID token's audience instead of the client's. */
  audience?: string;
  /** The ID token's issuer instead of its own. */
  tokenIssuer?: string;
  /** Seconds from now the ID token expires; negative for one already expired. */
  expiresIn?: number;
  /** How the ID token is signed: not at all, with the client's secret, or with a key it does not publish. */
  signing?: "none" | "hs256" | "unpublished";
  /** The ID token signing algorithms discovery says it uses, instead of RS256 alone. */
  signingAlgs?: string[];
  /** User information about another subject. */
  userinfoSubject?: string;
  /** Leave the ID token out of the token response. */
  noIdToken?: boolean;
}

interface Pending {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string | null;
  scope: string;
  person: TestPerson;
  used: boolean;
}

export interface TestProvider {
  issuer: string;
  /** Who the next authorization signs in as; null shows the page that lists people. */
  approveAs(person: TestPerson | null): void;
  misbehave: Misbehaviour;
  people: TestPerson[];
  clients: TestClientRegistration[];
  /** Codes exchanged so far, and failed exchanges, for tests to read. */
  exchanges: { ok: number; refused: number };
  /** Every request it received, by path. */
  requests: string[];
  /** Every code, access token, and ID token it gave out, for tests that look for them where they must not be. */
  issued: string[];
  /** Every client secret it was sent, right or wrong. */
  secrets: string[];
  close(): Promise<void>;
}

const b64u = (data: Buffer | string) => Buffer.from(data).toString("base64url");

function signJwt(
  payload: Record<string, unknown>,
  how: { key: KeyObject; kid: string } | { secret: string } | null,
): string {
  if (how === null) {
    return `${b64u(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64u(JSON.stringify(payload))}.`;
  }
  const header =
    "secret" in how ? { alg: "HS256", typ: "JWT" } : { alg: "RS256", typ: "JWT", kid: how.kid };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const signature =
    "secret" in how
      ? createHmac("sha256", how.secret).update(input).digest()
      : sign("sha256", Buffer.from(input), how.key);
  return `${input}.${b64u(signature)}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Starts a provider on a free loopback port. */
export async function startTestProvider(options: {
  clients: TestClientRegistration[];
  people?: TestPerson[];
  /** A path after the origin in the issuer, such as `/realms/novi`. */
  path?: string;
  port?: number;
}): Promise<TestProvider> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = randomBytes(6).toString("hex");
  const path = options.path ?? "";
  const codes = new Map<string, Pending>();
  const accessTokens = new Map<string, TestPerson>();
  const sockets = new Set<import("node:net").Socket>();
  let chosen: TestPerson | null = null;

  const provider: TestProvider = {
    issuer: "",
    approveAs(person) {
      chosen = person;
    },
    misbehave: {},
    people: options.people ?? [],
    clients: options.clients,
    exchanges: { ok: 0, refused: 0 },
    requests: [],
    issued: [],
    secrets: [],
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };

  const metadata = () => ({
    issuer: provider.misbehave.discoveryIssuer ?? provider.issuer,
    authorization_endpoint: `${provider.issuer}/authorize`,
    token_endpoint: `${provider.issuer}/token`,
    userinfo_endpoint: `${provider.issuer}/userinfo`,
    ...(provider.misbehave.noJwksUri ? {} : { jwks_uri: `${provider.issuer}/jwks` }),
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: provider.misbehave.signingAlgs ?? ["RS256"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    scopes_supported: ["openid", "email", "profile", "groups"],
    authorization_response_iss_parameter_supported: true,
  });

  const approve = (response: ServerResponse, params: URLSearchParams, person: TestPerson) => {
    const redirectUri = params.get("redirect_uri") ?? "";
    const target = new URL(redirectUri);
    const state = params.get("state");
    if (state !== null) target.searchParams.set("state", state);
    const iss = provider.misbehave.responseIss;
    if (iss !== "none")
      target.searchParams.set(
        "iss",
        iss === "other" ? "http://127.0.0.1:1/other" : provider.issuer,
      );
    if (provider.misbehave.authorizeError) {
      target.searchParams.set("error", provider.misbehave.authorizeError);
      target.searchParams.set("error_description", "<script>alert('provider text')</script>");
    } else {
      const code = randomBytes(24).toString("base64url");
      codes.set(code, {
        clientId: params.get("client_id") ?? "",
        redirectUri,
        challenge: params.get("code_challenge") ?? "",
        nonce: params.get("nonce"),
        scope: params.get("scope") ?? "",
        person,
        used: false,
      });
      target.searchParams.set("code", code);
      provider.issued.push(code);
    }
    response.writeHead(302, { location: target.href });
    response.end();
  };

  const authorize = (response: ServerResponse, params: URLSearchParams) => {
    const client = provider.clients.find((each) => each.clientId === params.get("client_id"));
    const redirectUri = params.get("redirect_uri") ?? "";
    // An unknown client or redirect address is never redirected to: shown as an error page.
    if (!client?.redirectUris.includes(redirectUri)) {
      response.writeHead(400, { "content-type": "text/plain" });
      response.end("Unknown client or redirect address.");
      return;
    }
    if (
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !(params.get("code_challenge") ?? "").match(/^[A-Za-z0-9_-]{43}$/) ||
      !(params.get("scope") ?? "").split(" ").includes("openid")
    ) {
      response.writeHead(400, { "content-type": "text/plain" });
      response.end("Bad authorization request.");
      return;
    }
    const pick = params.get("person");
    const person = pick !== null ? provider.people.find((each) => each.sub === pick) : chosen;
    if (person) {
      approve(response, params, person);
      return;
    }
    // A page that lists who may sign in, for a person in a browser.
    const items = provider.people
      .map((each) => {
        const next = new URLSearchParams(params);
        next.set("person", each.sub);
        const label = String(each.claims.name ?? each.sub);
        return `<li><a href="${escapeHtml(`${path}/authorize?${next}`)}">${escapeHtml(label)}</a> <span>${escapeHtml(String(each.claims.email ?? ""))}</span></li>`;
      })
      .join("");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Test provider: sign in</title></head><body><h1>Sign in to the test provider</h1><ul>${items}</ul></body></html>`,
    );
  };

  const token = async (request: IncomingMessage, response: ServerResponse) => {
    const refuse = (status: number, error: string) => {
      provider.exchanges.refused++;
      json(response, status, { error, error_description: "<b>provider text</b> secret=hunter2" });
    };
    const form = new URLSearchParams(await readBody(request));
    let clientId = form.get("client_id");
    let secret = form.get("client_secret");
    const basic = /^Basic (.+)$/i.exec(request.headers.authorization ?? "");
    if (basic?.[1]) {
      // RFC 6749, 2.3.1: each part is form-encoded before the two are joined.
      const [id, given] = Buffer.from(basic[1], "base64").toString("utf8").split(":");
      const formDecoded = (text: string) => decodeURIComponent(text.replace(/\+/g, " "));
      clientId = formDecoded(id ?? "");
      secret = formDecoded(given ?? "");
    }
    if (secret !== null) provider.secrets.push(secret);
    const client = provider.clients.find((each) => each.clientId === clientId);
    if (!client) return refuse(401, "invalid_client");
    if (
      client.clientSecret !== null &&
      (secret === null || !sameText(secret, client.clientSecret))
    ) {
      return refuse(401, "invalid_client");
    }
    if (provider.misbehave.tokenError) return refuse(400, provider.misbehave.tokenError);
    if (form.get("grant_type") !== "authorization_code")
      return refuse(400, "unsupported_grant_type");
    const code = form.get("code") ?? "";
    const pending = codes.get(code);
    if (!pending || pending.clientId !== client.clientId) return refuse(400, "invalid_grant");
    if (pending.used) {
      // A code used twice: refused, and (as the specification advises) never good again.
      codes.delete(code);
      return refuse(400, "invalid_grant");
    }
    pending.used = true;
    if (form.get("redirect_uri") !== pending.redirectUri) return refuse(400, "invalid_grant");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || challenge !== pending.challenge) {
      return refuse(400, "invalid_grant");
    }
    const now = Math.floor(Date.now() / 1000);
    const m = provider.misbehave;
    const claims: Record<string, unknown> = {
      ...pending.person.claims,
      iss: m.tokenIssuer ?? provider.issuer,
      sub: pending.person.sub,
      aud: m.audience ?? client.clientId,
      iat: now,
      exp: now + (m.expiresIn ?? 300),
      ...(pending.nonce !== null || m.nonce !== undefined
        ? { nonce: m.nonce ?? pending.nonce }
        : {}),
    };
    const signing =
      m.signing === "none"
        ? null
        : m.signing === "hs256"
          ? { secret: client.clientSecret ?? "public" }
          : {
              key: m.signing === "unpublished" ? other.privateKey : privateKey,
              kid: m.signing === "unpublished" ? "not-published" : kid,
            };
    const accessToken = randomBytes(24).toString("base64url");
    accessTokens.set(accessToken, pending.person);
    provider.exchanges.ok++;
    const idToken = signJwt(claims, signing);
    provider.issued.push(accessToken, idToken);
    json(response, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 300,
      scope: pending.scope,
      ...(m.noIdToken ? {} : { id_token: idToken }),
    });
  };

  const userinfo = (request: IncomingMessage, response: ServerResponse) => {
    const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const person = bearer ? accessTokens.get(bearer) : undefined;
    if (!person) {
      response.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' });
      response.end();
      return;
    }
    json(response, 200, {
      sub: provider.misbehave.userinfoSubject ?? person.sub,
      // Claims only user information gives.
      locale: "en-GB",
      ...person.claims,
      ...person.userinfo,
    });
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = url.pathname.startsWith(path) ? url.pathname.slice(path.length) : url.pathname;
    provider.requests.push(route);
    const m = provider.misbehave;
    if (route === "/.well-known/openid-configuration") {
      if (m.discoveryRedirect) {
        response.writeHead(302, { location: m.discoveryRedirect });
        response.end();
        return;
      }
      if (m.discoveryEndless) {
        response.writeHead(200, { "content-type": "application/json" });
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        const write = () => {
          if (!response.destroyed && response.write(chunk)) setImmediate(write);
          else if (!response.destroyed) response.once("drain", write);
        };
        write();
        return;
      }
      const answer = () => json(response, 200, metadata());
      if (m.discoveryDelayMs) setTimeout(answer, m.discoveryDelayMs);
      else answer();
      return;
    }
    if (route === "/jwks") {
      const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
      json(response, 200, { keys: m.emptyKeys ? [] : [jwk] });
      return;
    }
    if (route === "/authorize" && request.method === "GET")
      return authorize(response, url.searchParams);
    if (route === "/token" && request.method === "POST") {
      token(request, response).catch(() => json(response, 500, { error: "server_error" }));
      return;
    }
    if (route === "/userinfo") return userinfo(request, response);
    response.writeHead(404);
    response.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  provider.issuer = `http://127.0.0.1:${port}${path}`;
  return provider;
}
