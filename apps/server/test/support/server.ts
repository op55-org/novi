import {
  authRoutes,
  type CollectionNode,
  collectionRoutes,
  datasourceRoutes,
  type ErrorBody,
  type ErrorCode,
  groupRoutes,
  type Me,
  meRoutes,
  type RouteContract,
  type RouteInput,
  type RouteResponse,
  routeUrl,
  userRoutes,
} from "@novi/core";
import type { FunctionRegistry } from "@novi/query";
import { postgres } from "@novi/sql";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import type { ToolRegistry } from "../../src/agents/registry.ts";
import { type AppDependencies, createApp, type NoviApp } from "../../src/app.ts";
import type { ChannelRegistry } from "../../src/channels/registry.ts";
import { loadConfig } from "../../src/config.ts";
import type { DatabaseHandle } from "../../src/db/database.ts";
import { collections, dashboards, questions } from "../../src/db/schema.ts";
import type { EngineDefinition } from "../../src/engines.ts";
import { ensureSetupLink } from "../../src/identity/accounts.ts";
import type { SignInRegistry } from "../../src/identity/providers.ts";
import type { RunLimits } from "../../src/pipeline/limits.ts";
import type { Clock } from "../../src/platform/clock.ts";
import { memoryLogger } from "../../src/platform/logger.ts";
import { createPasswordHasher, type PasswordHasher } from "../../src/platform/passwords.ts";
import { createSecretBox } from "../../src/platform/secret-box.ts";
import type { DrawingLimits } from "../../src/subscriptions/pictures.ts";
import { type TestDatabase, testDatabase } from "./embedded.ts";
import { createFakeDriver, type FakeState, fakeState, permissiveContext } from "./fake-driver.ts";

/**
 * A server over a PGlite in memory (`embedded.ts`) for route tests, with a clock tests
 * move, cheap password hashing, a fake driver, and every response checked
 * against its contract.
 */

export const ORIGIN = "http://novi.test";
export const TEST_KEY = Buffer.alloc(32, 7);
/**
 * How long a report of a test's server, the cluster's (`cluster.ts`) too, waits for its charts:
 * reached only by a drawing that hangs, since how long one takes is the machine's.
 */
export const PATIENT_DRAWING: DrawingLimits = { startMs: 600_000, drawingMs: 600_000 };

export interface ManualClock extends Clock {
  advance(ms: number): void;
  set(date: Date): void;
}

export function manualClock(start = new Date("2026-03-02T09:00:00Z")): ManualClock {
  let now = start.getTime();
  return {
    now: () => new Date(now),
    advance: (ms) => {
      now += ms;
    },
    set: (date) => {
      now = date.getTime();
    },
  };
}

export interface TestServer extends NoviApp {
  database: DatabaseHandle;
  clock: ManualClock;
  logs: ReturnType<typeof memoryLogger>;
  fake: FakeState;
  /** A client without a session. */
  client(options?: ClientOptions): TestClient;
  /** Runs setup and returns the first administrator's client. */
  setupAdmin(): Promise<TestClient>;
  /** Invites someone as `admin`, accepts the invitation, and returns their client. */
  addUser(
    admin: TestClient,
    input: { email: string; name: string; groupIds?: string[] },
  ): Promise<TestClient>;
  /**
   * Keeps what its database holds now, and returns what starts a server
   * like it over a database of its own with that, as often as it is
   * called, its clock where this one's is now. People stay signed in
   * (`TestClient.at`); a fake engine's tables are not copied. For a server
   * whose database is its own.
   */
  copies(): Promise<
    (changes?: Pick<TestServerOptions, "runLimits" | "tools">) => Promise<TestServer>
  >;
  stop(): Promise<void>;
}

export interface TestServerOptions {
  env?: Record<string, string>;
  /** The engines it offers; one fake engine over tables in memory when absent. */
  engines?: readonly EngineDefinition[];
  /** A built web app to serve. */
  webDist?: string;
  /** Lower limits for query runs. */
  runLimits?: Partial<RunLimits>;
  /** The application database (migrated here); a new one in memory when absent. */
  database?: DatabaseHandle;
  /** How passwords are hashed; a cheap scrypt when absent. */
  passwords?: PasswordHasher;
  /** The sign-in providers; the built-in ones when absent. */
  signIn?: SignInRegistry;
  /** The channels reports go out by; Novi's own when absent. */
  channels?: ChannelRegistry;
  /** The tools agents may call; Novi's own when absent. */
  tools?: ToolRegistry;
  /** Where the documents apps are identified by may be read; public addresses alone when absent. */
  appDocuments?: AppDependencies["appDocuments"];
  /** The functions questions may call; Novi's own when absent. */
  functions?: FunctionRegistry;
  /** The clock; one of its own, set by hand, when absent. */
  clock?: ManualClock;
}

export async function createTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const own = options.database ? null : await testDatabase();
  return serverOver(options, options.database ?? (own as TestDatabase), own);
}

/** A server over `database`, which is `own` where it is the server's own. */
async function serverOver(
  options: TestServerOptions,
  database: DatabaseHandle,
  own: TestDatabase | null,
): Promise<TestServer> {
  await database.migrate();
  const config = loadConfig({
    NOVI_SITE_URL: ORIGIN,
    NOVI_SECRET_KEY: TEST_KEY.toString("base64"),
    ...options.env,
  });
  const clock = options.clock ?? manualClock();
  const logs = memoryLogger("debug");
  const fake = fakeState();
  const novi = createApp({
    config,
    db: database.db,
    ready: database.ready,
    engines: options.engines ?? [{ driver: createFakeDriver(fake), dialect: postgres }],
    connectContext: permissiveContext,
    logger: logs,
    secrets: createSecretBox([TEST_KEY]),
    clock,
    passwords: options.passwords ?? createPasswordHasher({ cost: { ln: 4, r: 8, p: 1 } }),
    validateResponses: true,
    drawing: PATIENT_DRAWING,
    webDist: options.webDist ?? null,
    ...(options.runLimits ? { runLimits: options.runLimits } : {}),
    ...(options.signIn ? { signIn: options.signIn } : {}),
    ...(options.channels ? { channels: options.channels } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.appDocuments ? { appDocuments: options.appDocuments } : {}),
    ...(options.functions ? { functions: options.functions } : {}),
  });

  const server: TestServer = {
    ...novi,
    database,
    clock,
    logs,
    fake,
    client: (clientOptions) =>
      new TestClient(novi, { origin: config.site.origin, ...clientOptions }),
    async setupAdmin() {
      const link = await ensureSetupLink(novi.services);
      const token = link?.split("#token=")[1];
      if (!token) throw new Error("No setup link: the server is already set up.");
      const client = server.client();
      await client.ok(authRoutes.setup, {
        body: { token, email: "admin@example.com", name: "Ada Admin", password: "correct horse" },
      });
      return client;
    },
    async addUser(admin, input) {
      const created = await admin.ok(userRoutes.create, { body: input });
      const token = created.invitation?.url.split("#token=")[1] ?? "";
      const client = server.client();
      await client.ok(authRoutes.completeLink, { body: { token, password: "a good password" } });
      return client;
    },
    async copies() {
      if (own === null) throw new Error("A server over a database it was given is not copied.");
      const open = await own.copies();
      const at = clock.now();
      return async (changes = {}) => {
        const copy = await open();
        return serverOver({ ...options, ...changes, clock: manualClock(at) }, copy, copy);
      };
    },
    async stop() {
      await novi.close();
      await database.close();
    },
  };
  return server;
}

export interface ClientOptions {
  /** The peer address the request appears to come from. */
  ip?: string;
  /** The `Origin` it sends by default; the test site's otherwise. */
  origin?: string;
}

export interface CallOptions {
  /** `Origin` to send; the site's own by default; null sends none. */
  origin?: string | null;
  /** Leave out `X-Novi-Request`. */
  withoutRequestHeader?: boolean;
  headers?: Record<string, string>;
  /** Aborts when the browser gives the request up. */
  signal?: AbortSignal;
}

export interface CallResult {
  status: number;
  body: unknown;
  headers: Headers;
}

/** Calls routes by their contracts, keeping the session cookie like a browser. */
export class TestClient {
  cookie: string | null = null;
  /**
   * The password its person last set up, signed in, or changed to through
   * this client, when there was one: what making a token asks for again.
   */
  password: string | null = null;
  readonly #novi: Pick<NoviApp, "app">;
  readonly #options: ClientOptions;

  constructor(novi: Pick<NoviApp, "app">, options: ClientOptions = {}) {
    this.#novi = novi;
    this.#options = options;
  }

  /** Its person signed in at another server over the same people: a copy of its own (`TestServer.copies`). */
  at(novi: Pick<NoviApp, "app">): TestClient {
    const client = new TestClient(novi, this.#options);
    client.cookie = this.cookie;
    client.password = this.password;
    return client;
  }

  async call<R extends RouteContract>(
    route: R,
    input: RouteInput<R>,
    options: CallOptions = {},
  ): Promise<CallResult> {
    const params = input.params as Record<string, string> | undefined;
    const query = input.query as Record<string, unknown> | undefined;
    const headers: Record<string, string> = { ...options.headers };
    if (route.method !== "GET") {
      const origin =
        options.origin === undefined ? (this.#options.origin ?? ORIGIN) : options.origin;
      if (origin !== null) headers.origin = origin;
      if (!options.withoutRequestHeader) headers["x-novi-request"] = "1";
    }
    if (input.body !== undefined) headers["content-type"] = "application/json";
    if (this.cookie) headers.cookie = this.cookie;
    const response = await this.#novi.app.request(
      routeUrl(route.path, params, query),
      {
        method: route.method,
        headers,
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      { incoming: { socket: { remoteAddress: this.#options.ip ?? "203.0.113.5" } } },
    );
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) {
      const [pair] = setCookie.split(";");
      const [name, value] = (pair ?? "").split("=");
      this.cookie = value && !/max-age=0/i.test(setCookie) ? `${name}=${value}` : null;
    }
    const sent = input.body as Record<string, unknown> | undefined;
    if (response.status === 200 && sent !== undefined) {
      const password = route.path === "/api/v1/me/password" ? sent.newPassword : sent.password;
      const signsIn =
        route.path === "/api/v1/me/password" ||
        ["/api/v1/setup", "/api/v1/auth/sign-in", "/api/v1/auth/link/complete"].includes(
          route.path,
        );
      if (signsIn && typeof password === "string") this.password = password;
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, body, headers: response.headers };
  }

  /** Calls a route and expects it to succeed; returns its typed answer. */
  async ok<R extends RouteContract>(
    route: R,
    input: RouteInput<R>,
    options?: CallOptions,
  ): Promise<RouteResponse<R>> {
    const result = await this.call(route, input, options);
    if (result.status !== 200) {
      throw new Error(
        `${route.method} ${route.path} answered ${result.status}: ${JSON.stringify(result.body)}`,
      );
    }
    return result.body as RouteResponse<R>;
  }

  /** Calls a route and expects it to fail with `code`; returns the error. */
  async fails<R extends RouteContract>(
    route: R,
    input: RouteInput<R>,
    code: ErrorCode,
    options?: CallOptions,
  ): Promise<ErrorBody["error"]> {
    const result = await this.call(route, input, options);
    expect(
      { status: result.status, body: result.body },
      `${route.method} ${route.path} should fail with ${code}`,
    ).toMatchObject({ body: { error: { code } } });
    return (result.body as ErrorBody).error;
  }

  me(): Promise<Me> {
    return this.ok(meRoutes.get, {});
  }
}

/**
 * Changes a person as an administrator's form does: reads them, then sends
 * the changes with the revision read.
 */
export async function changePerson(
  admin: TestClient,
  id: string,
  changes: Omit<RouteInput<typeof userRoutes.update>["body"], "revision">,
) {
  const { revision } = await admin.ok(userRoutes.get, { params: { id } });
  return admin.ok(userRoutes.update, { params: { id }, body: { revision, ...changes } });
}

/**
 * Changes a data source's properties as an administrator's form does:
 * reads it, then sends the changes with the revision read.
 */
export async function changeSource(
  admin: Pick<TestClient, "ok">,
  id: string,
  changes: Omit<RouteInput<typeof datasourceRoutes.update>["body"], "revision">,
) {
  const { revision } = await admin.ok(datasourceRoutes.get, { params: { id } });
  return admin.ok(datasourceRoutes.update, { params: { id }, body: { revision, ...changes } });
}

/** Makes a group as `admin` and returns its id. */
export async function makeGroup(admin: TestClient, name: string): Promise<string> {
  return (await admin.ok(groupRoutes.create, { body: { name } })).id;
}

/**
 * The revision a collection, question, or dashboard is at now, as a screen
 * would have read it before changing it.
 */
export async function revisionOf(
  server: Pick<TestServer, "services">,
  kind: "collection" | "question" | "dashboard",
  id: string,
): Promise<number> {
  const table = { collection: collections, question: questions, dashboard: dashboards }[kind];
  const [row] = await server.services.db
    .select({ revision: table.revision })
    .from(table)
    .where(eq(table.id, id));
  if (!row) throw new Error(`There is no ${kind} ${id}.`);
  return row.revision;
}

/**
 * Every collection a person's tree shows, read as the sidebar reads it: the
 * tops, then what each node holds, a level at a time.
 */
export async function wholeTree(client: TestClient): Promise<CollectionNode[]> {
  const { collections: tops } = await client.ok(collectionRoutes.tree, {});
  const nodes = [...tops];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    if (!node?.hasChildren) continue;
    let cursor: string | undefined;
    do {
      const part = await client.ok(collectionRoutes.children, {
        params: { id: node.id },
        query: cursor ? { cursor } : {},
      });
      nodes.push(...part.collections);
      cursor = part.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  return nodes;
}
