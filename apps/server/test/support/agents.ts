import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  type AgentScope,
  type AgentSettings,
  agentAdminRoutes,
  DEFAULT_AGENT_SETTINGS,
  newId,
  type RouteInput,
  tokenRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import type { NoviApp } from "../../src/app.ts";
import { accessTokens } from "../../src/db/schema.ts";
import { ORIGIN, type TestClient } from "./server.ts";

/**
 * Agents in tests: turning them on, making tokens as a person does, and an
 * MCP client of the maintained SDK that reaches the app in process, as an
 * outside client reaches the served app over HTTP.
 */

/** The endpoint's address on the test site. */
export const MCP_URL = new URL("/mcp", ORIGIN);

/** Where the test site's endpoint takes a token, and which apps it takes one from. */
export const HERE = { resource: MCP_URL.href, apps: DEFAULT_AGENT_SETTINGS.apps };

/** Turns agents on as an administrator's form does, with any other changes. */
export async function turnOnAgents(
  admin: TestClient,
  change: Partial<AgentSettings> = {},
): Promise<AgentSettings> {
  const current = await admin.ok(agentAdminRoutes.settings, {});
  const saved = await admin.ok(agentAdminRoutes.updateSettings, {
    body: {
      revision: current.revision,
      settings: { ...current.settings, enabled: true, ...change },
    },
  });
  return saved.settings;
}

/** Changes the settings as an administrator's form does. */
export async function changeAgentSettings(
  admin: TestClient,
  change: Partial<AgentSettings>,
): Promise<AgentSettings> {
  const current = await admin.ok(agentAdminRoutes.settings, {});
  const saved = await admin.ok(agentAdminRoutes.updateSettings, {
    body: { revision: current.revision, settings: { ...current.settings, ...change } },
  });
  return saved.settings;
}

type TokenInput = RouteInput<typeof tokenRoutes.create>["body"];

/** Makes a token as its person does; returns its text and id. */
export async function makeToken(
  person: TestClient,
  scopes: AgentScope[],
  more: Partial<TokenInput> = {},
): Promise<{ secret: string; id: string }> {
  const made = await person.ok(tokenRoutes.create, {
    body: {
      name: `Token ${scopes.join(" ")}`,
      scopes,
      ...(person.password === null ? {} : { password: person.password }),
      ...more,
    },
  });
  return { secret: made.secret, id: made.token.id };
}

/** Gives the person of `like`, a token of theirs, `count` more as live as it, whose texts nobody holds. */
export async function moreTokens(
  { services }: Pick<NoviApp, "services">,
  like: { id: string },
  count: number,
): Promise<void> {
  const [row] = await services.db.select().from(accessTokens).where(eq(accessTokens.id, like.id));
  if (!row) throw new Error("There is no such token.");
  await services.db
    .insert(accessTokens)
    .values(Array.from({ length: count }, () => ({ ...row, id: newId(), tokenHash: newId() })));
}

/** A `fetch` that reaches the app in process from `ip`, as the network would. */
export function appFetch(novi: Pick<NoviApp, "app">, ip = "198.51.100.7"): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) =>
    novi.app.request(url instanceof Request ? url : String(url), init, {
      incoming: { socket: { remoteAddress: ip } },
    })) as typeof fetch;
}

export interface ConnectOptions {
  /** `legacy` speaks 2025-11-25 with `initialize`; `auto` negotiates the newest the server speaks. */
  mode?: "legacy" | "auto";
  headers?: Record<string, string>;
  ip?: string;
  name?: string;
}

/** An SDK client connected to the app's endpoint with `secret` as its bearer token. */
export async function connect(
  novi: Pick<NoviApp, "app">,
  secret: string | null,
  options: ConnectOptions = {},
): Promise<Client> {
  const client = new Client(
    { name: options.name ?? "Test agent", version: "1.0" },
    options.mode === "auto" ? { versionNegotiation: { mode: "auto" } } : {},
  );
  const headers: Record<string, string> = { ...options.headers };
  if (secret !== null) headers.authorization = `Bearer ${secret}`;
  await client.connect(
    new StreamableHTTPClientTransport(MCP_URL, {
      fetch: appFetch(novi, options.ip),
      requestInit: { headers },
    }),
  );
  return client;
}

/** One raw request to the endpoint: for what no well-behaved client sends. */
export function rawMcp(
  novi: Pick<NoviApp, "app">,
  input: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    path?: string;
    ip?: string;
  },
): Promise<Response> {
  const method = input.method ?? "POST";
  return appFetch(novi, input.ip)(new URL(input.path ?? "/mcp", ORIGIN), {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...input.headers,
    },
    ...(input.body === undefined
      ? {}
      : { body: typeof input.body === "string" ? input.body : JSON.stringify(input.body) }),
  });
}

/** The JSON-RPC message a legacy client sends first. */
export const initializeMessage = (protocolVersion = "2025-11-25") => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "raw", version: "1" },
  },
});

/** A tool call's structured answer, or its refusal, from what the SDK returns. */
export function structured(result: unknown): Record<string, unknown> {
  const value = (result as { structuredContent?: unknown }).structuredContent;
  if (typeof value !== "object" || value === null) {
    throw new Error(`The call answered without structured content: ${JSON.stringify(result)}`);
  }
  return value as Record<string, unknown>;
}
