import {
  Client,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { type AgentScope, agentAppAdminRoutes, connectRoutes, tokenRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_TOKEN_MS } from "../src/identity/app-tokens.ts";
import { newToken } from "../src/platform/tokens.ts";
import { appFetch, turnOnAgents } from "./support/agents.ts";
import {
  allow,
  askedOf,
  CALLBACK,
  createConnectServer,
  get,
  pageRequest,
  post,
  RESOURCE,
  SITE,
} from "./support/app-client.ts";
import { type DocumentSite, documentSite } from "./support/app-documents.ts";
import type { TestClient, TestServer } from "./support/server.ts";

/**
 * The whole way, with the protocol's maintained client: given nothing but
 * the endpoint's address it finds where to sign in, says what it is, sends
 * its person there, and trades what comes back, works, refreshes, asks for
 * more, and is ended. What it does it decides itself; a test only answers
 * as the person, and reads what it holds.
 */

let site: DocumentSite;
let server: TestServer;
let admin: TestClient;
let ann: TestClient;

beforeAll(async () => {
  site = await documentSite([CALLBACK]);
  server = await createConnectServer({ appDocuments: site.options });
  admin = await server.setupAdmin();
  ann = await server.addUser(admin, { email: "ann@example.com", name: "Ann" });
  await turnOnAgents(admin, { results: "rows" });
});

afterAll(async () => {
  await server?.stop();
  await site?.stop();
});

/** What an app keeps of its connection, as the client asks it to. */
class Kept implements OAuthClientProvider {
  readonly redirectUrl = CALLBACK;
  readonly clientMetadata: OAuthClientMetadata = {
    client_name: "SDK app",
    redirect_uris: [CALLBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  /** Its words on what went wrong are not a test's output. */
  readonly sdkLogger = {};
  clientMetadataUrl?: string;
  info: StoredOAuthClientInformation | undefined;
  held: StoredOAuthTokens | undefined;
  discovered: OAuthDiscoveryState | undefined;
  /** Where the person was last sent, and with what. */
  sent: URL | undefined;
  lastState = "";
  #verifier = "";

  state(): string {
    this.lastState = newToken();
    return this.lastState;
  }
  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.info;
  }
  saveClientInformation(info: StoredOAuthClientInformation): void {
    this.info = info;
  }
  tokens(): StoredOAuthTokens | undefined {
    return this.held;
  }
  saveTokens(tokens: StoredOAuthTokens): void {
    this.held = tokens;
  }
  redirectToAuthorization(url: URL): void {
    this.sent = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.#verifier = verifier;
  }
  codeVerifier(): string {
    return this.#verifier;
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovered;
  }
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovered = state;
  }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "client") this.info = undefined;
    if (scope === "all" || scope === "tokens") this.held = undefined;
    if (scope === "all" || scope === "discovery") this.discovered = undefined;
  }
}

const MODES = ["legacy", "auto"] as const;
type Mode = (typeof MODES)[number];

/** A client of the app `kept` belongs to, not yet connected, and its transport. */
function clientOf(kept: Kept, mode: Mode) {
  const client = new Client(
    { name: "SDK app", version: "1.0" },
    mode === "auto" ? { versionNegotiation: { mode: "auto" } } : {},
  );
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    authProvider: kept,
    fetch: appFetch(server),
  });
  return { client, transport };
}

/** What `person` does with the page the app sent them to: allows `scopes`; returns what comes back. */
async function answered(kept: Kept, person: TestClient, scopes: AgentScope[] = []) {
  const { sent } = kept;
  if (!sent) throw new Error("The app sent nobody anywhere.");
  expect(`${sent.origin}${sent.pathname}`).toBe(`${SITE}/oauth/authorize`);
  const { ticket } = await askedOf(server, person, sent.search.slice(1));
  const back = await allow(person, ticket, { scopes });
  expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
  expect(back.searchParams.get("state")).toBe(kept.lastState);
  return back.searchParams;
}

/** Connects the app: refused, sent to sign in, answered by `person`, and connected. */
async function connected(kept: Kept, mode: Mode, person: TestClient, scopes: AgentScope[] = []) {
  const first = clientOf(kept, mode);
  await expect(first.client.connect(first.transport)).rejects.toThrow(UnauthorizedError);
  await first.transport.finishAuth(await answered(kept, person, scopes));
  await first.client.close();
  const next = clientOf(kept, mode);
  await next.client.connect(next.transport);
  return next;
}

/** An app that says what it is by its document, by registering, or by what an administrator gave it. */
const WAYS: [string, () => Promise<Kept>][] = [
  [
    "a document",
    async () => {
      const kept = new Kept();
      kept.clientMetadataUrl = site.app("/sdk.json", { client_name: "SDK app" });
      return kept;
    },
  ],
  ["registering itself", async () => new Kept()],
  [
    "a secret an administrator gave it",
    async () => {
      const { app, secret } = await admin.ok(agentAppAdminRoutes.create, {
        body: { name: "SDK app", addresses: [CALLBACK], secret: true },
      });
      const kept = new Kept();
      kept.info = { client_id: app.id, client_secret: secret ?? "" };
      return kept;
    },
  ],
  [
    "a name an administrator gave it",
    async () => {
      const { app } = await admin.ok(agentAppAdminRoutes.create, {
        body: { name: "SDK app", addresses: [CALLBACK], secret: false },
      });
      const kept = new Kept();
      kept.info = { client_id: app.id };
      return kept;
    },
  ],
];

describe.each(MODES)("the maintained client, speaking %s", (mode) => {
  it.each(WAYS)(
    "known by %s, connects by the address alone, works, refreshes, and is ended",
    async (way, known) => {
      const kept = await known();
      const { client } = await connected(kept, mode, ann);
      expect(kept.info?.client_id).toBeDefined();
      if (way === "a document") expect(kept.info?.client_id).toBe(kept.clientMetadataUrl);
      expect(kept.held?.scope).toBe("content:read");

      const call = () => client.callTool({ name: "find_content", arguments: { words: "x" } });
      expect((await call()).isError).not.toBe(true);
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("read_dashboard");
      expect(tools).not.toContain("run_query");
      const [listed] = (await ann.ok(tokenRoutes.list, {})).tokens;
      expect(listed).toMatchObject({ name: "SDK app", app: { sentTo: "app.example" } });

      // The hour ends; the client notices, refreshes, and the call is answered.
      const before = kept.held;
      server.clock.advance(APP_TOKEN_MS);
      expect((await call()).isError).not.toBe(true);
      expect(kept.held?.access_token).not.toBe(before?.access_token);
      expect(kept.held?.refresh_token).not.toBe(before?.refresh_token);

      // It gives its token up where the metadata says, and its next call has to begin again.
      const metadata = kept.discovered?.authorizationServerMetadata;
      const revoked = await post(server, new URL(metadata?.revocation_endpoint ?? "").pathname, {
        token: kept.held?.refresh_token,
        client_id: kept.info?.client_id,
        client_secret: kept.info?.client_secret,
      });
      expect(revoked.status).toBe(200);
      kept.sent = undefined;
      await expect(call()).rejects.toThrow(UnauthorizedError);
      expect(kept.held).toBeUndefined();
      expect(kept.sent).toBeDefined();
      await client.close();
    },
  );

  it("disconnected by its person, has to ask again", async () => {
    const kept = new Kept();
    const { client } = await connected(kept, mode, ann);
    const [listed] = (await ann.ok(tokenRoutes.list, {})).tokens;
    await ann.ok(tokenRoutes.revoke, { params: { id: listed?.id ?? "" } });
    kept.sent = undefined;
    await expect(client.listTools()).rejects.toThrow(UnauthorizedError);
    expect(kept.sent).toBeDefined();
    // Allowed again, it works again.
    const again = clientOf(kept, mode);
    await again.transport.finishAuth(await answered(kept, ann));
    await again.client.connect(again.transport);
    expect((await again.client.listTools()).tools.length).toBeGreaterThan(0);
    await Promise.all([client.close(), again.client.close()]);
  });

  it("calling a tool it was not allowed, asks its person for that", async () => {
    const kept = new Kept();
    const { client, transport } = await connected(kept, mode, ann);
    kept.sent = undefined;
    const draft = () => client.callTool({ name: "draft_question", arguments: {} });
    await expect(draft()).rejects.toThrow(UnauthorizedError);
    const asked = kept.sent as URL | undefined;
    expect(asked?.searchParams.get("scope")?.split(" ")).toEqual(
      expect.arrayContaining(["content:read", "drafts:write"]),
    );
    await transport.finishAuth(await answered(kept, ann, ["drafts:write"]));
    expect(kept.held?.scope).toBe("content:read drafts:write");
    // Allowed now: refused for its empty input, and no longer for want of leave.
    expect(await draft()).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid-request" } },
    });
    await client.close();
  });
});

describe("the maintained client", () => {
  it("sends the person with everything Novi asks for", async () => {
    const kept = new Kept();
    const { client, transport } = clientOf(kept, "legacy");
    await expect(client.connect(transport)).rejects.toThrow(UnauthorizedError);
    expect(Object.fromEntries(kept.sent?.searchParams ?? [])).toMatchObject({
      response_type: "code",
      client_id: kept.info?.client_id,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      resource: RESOURCE,
      state: kept.lastState,
    });
    await client.close();
  });

  it("is told when its person declines, and by which server", async () => {
    const kept = new Kept();
    const { client, transport } = clientOf(kept, "legacy");
    await expect(client.connect(transport)).rejects.toThrow(UnauthorizedError);
    const { ticket } = await askedOf(server, ann, kept.sent?.search.slice(1) ?? "");
    const { location } = await ann.ok(connectRoutes.answer, { body: { ticket, allow: null } });
    const back = new URL(location).searchParams;
    expect(back.get("iss")).toBe(kept.discovered?.authorizationServerMetadata?.issuer);
    await expect(transport.finishAuth(back)).rejects.toThrow();
    expect(kept.held).toBeUndefined();
    await client.close();
  });

  it("trades nothing for an answer another server gave, by the issuer Novi names", async () => {
    const kept = new Kept();
    const { client, transport } = clientOf(kept, "legacy");
    await expect(client.connect(transport)).rejects.toThrow(UnauthorizedError);
    const back = await answered(kept, ann);
    const mixed = new URLSearchParams(back);
    mixed.set("iss", "https://other.test");
    await expect(transport.finishAuth(mixed)).rejects.toThrow();
    const unnamed = new URLSearchParams(back);
    unnamed.delete("iss");
    await expect(transport.finishAuth(unnamed)).rejects.toThrow();
    expect(kept.held).toBeUndefined();
    // The code was sent nowhere: it still works.
    await transport.finishAuth(back);
    expect(kept.held).toBeDefined();
    await client.close();
  });

  it("asks nobody to sign in while agents are off", async () => {
    await turnOnAgents(admin, { enabled: false });
    try {
      const kept = new Kept();
      const { client, transport } = clientOf(kept, "legacy");
      const failure = await client.connect(transport).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).not.toBeNull();
      expect(failure).not.toBeInstanceOf(UnauthorizedError);
      expect(kept.sent).toBeUndefined();
      expect((await get(server, "/oauth/authorize?client_id=x")).status).toBe(404);
    } finally {
      await turnOnAgents(admin);
    }
  });

  it("finds a request it was sent with is still a question the page can read", async () => {
    // What the address carries is what the client wrote, through the browser and back.
    const kept = new Kept();
    const { client, transport } = clientOf(kept, "legacy");
    await expect(client.connect(transport)).rejects.toThrow(UnauthorizedError);
    const request = await pageRequest(server, kept.sent?.search.slice(1) ?? "");
    expect(Buffer.from(request.slice(2), "base64url").toString()).toBe(kept.sent?.search.slice(1));
    await client.close();
  });
});
