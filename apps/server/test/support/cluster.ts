import { PGlite } from "@electric-sql/pglite";
import {
  attr,
  authRoutes,
  call,
  col,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  metadataRoutes,
  permissionRoutes,
  type Query,
  type StructuredQuery,
  userRoutes,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { createApp, type NoviApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type DatabaseHandle, embeddedDatabase } from "../../src/db/database.ts";
import { noSignals, type SignalChannel, type Signals } from "../../src/db/signals.ts";
import { ensureSetupLink } from "../../src/identity/accounts.ts";
import type { ClusterTiming } from "../../src/jobs/servers.ts";
import type { RunLimits } from "../../src/pipeline/limits.ts";
import { memoryLogger } from "../../src/platform/logger.ts";
import { createPasswordHasher } from "../../src/platform/passwords.ts";
import { createSecretBox } from "../../src/platform/secret-box.ts";
import { type CountingState, countingState, createCountingDriver } from "./counting-driver.ts";
import { permissiveContext } from "./fake-driver.ts";
import { changePerson, makeGroup, ORIGIN, TEST_KEY, TestClient } from "./server.ts";

/**
 * Several Novi servers on one application database, in one process: one
 * PGlite that every server reaches through a handle of its own, sharing
 * with the others as servers on one PostgreSQL do (rows, row locks,
 * advisory locks), all reading one slow data source that counts the
 * statements it receives. PGlite runs one statement and one transaction at
 * a time, which is a stricter order than PostgreSQL's, and has no `LISTEN`
 * between servers: signals are a bus in the process, or none.
 *
 * (PGlite served over the wire protocol cannot stand in here: its
 * multiplexer interleaves the protocol messages of concurrent connections,
 * so two servers' statements corrupt each other. PostgreSQL mode's own
 * driver is tested over the wire with one connection, in
 * `postgres-mode.test.ts`.)
 *
 * | Person | Data |
 * | --- | --- |
 * | admin | everything |
 * | analyst | `query` and SQL on the source |
 * | emea, apac | `query` on `orders`, limited to their `region` |
 */

export interface ClusterServer {
  novi: NoviApp;
  database: DatabaseHandle;
  logs: ReturnType<typeof memoryLogger>;
  /** Whether it was killed or retired: it no longer reaches the database. */
  dead: boolean;
}

/**
 * A server's own way to the shared PGlite, which `cut` ends: every
 * statement it sends afterwards fails, as on a connection that is gone.
 */
function reachOf(client: PGlite): { handle: PGlite; cut(): void } {
  let cut = false;
  const gone = () => Promise.reject(new Error("Connection terminated: the server is gone."));
  const handle = new Proxy(client, {
    get(target, property) {
      if (property === "close") return async () => {};
      if (["query", "exec", "transaction", "sql"].includes(String(property))) {
        const method = Reflect.get(target, property, target) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => (cut ? gone() : method.apply(target, args));
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    handle,
    cut: () => {
      cut = true;
    },
  };
}

export type Person = "admin" | "analyst" | "emea" | "apac";

export interface Cluster {
  servers: ClusterServer[];
  source: CountingState;
  /** The data source's id. */
  datasourceId: string;
  /** A client of `server` signed in as `person`. */
  client(server: number, person: Person): TestClient;
  /** SQL on the source, written by hand. */
  native(text: string): Query;
  /** A question on `orders`, grouped by region. */
  byRegion(): StructuredQuery;
  /**
   * Kills a server: its database connections end, so it renews nothing and
   * ends nothing it claimed, as a server that died; what it runs at the
   * data source runs on.
   */
  kill(server: number): Promise<void>;
  /** Starts one more server; returns its index. */
  add(): Promise<number>;
  /** Stops a server as it stops on SIGTERM. */
  retire(server: number): Promise<void>;
  stop(): Promise<void>;
}

export interface ClusterOptions {
  servers: number;
  /** The data source's statement limit. */
  statementLimit: number;
  delayMs?: number;
  timing?: Partial<ClusterTiming>;
  runLimits?: Partial<RunLimits>;
  /** `bus`: signals reach every server, as `LISTEN` would; `none`: servers only poll. */
  signals?: "bus" | "none";
  /** Seconds the source caches results; none when absent. */
  cacheTtlSeconds?: number;
}

/** Signals delivered in this process to every server, as PostgreSQL's would be. */
function signalBus(): () => Signals {
  const listeners = new Map<string, Set<(payload: string) => void>>();
  return () => ({
    listening: true,
    async publish(channel: SignalChannel, payload: string) {
      setImmediate(() => {
        for (const listener of listeners.get(channel) ?? []) listener(payload);
      });
    },
    subscribe(channel, listener) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    },
    async close() {},
  });
}

/** Short enough for tests, long enough that a busy test machine does not lose its heartbeats. */
export const FAST_TIMING: ClusterTiming = {
  heartbeatMs: 100,
  leaseMs: 2_000,
  pollMs: 100,
  fastPollMs: 25,
};

export async function startCluster(options: ClusterOptions): Promise<Cluster> {
  const pglite = await PGlite.create();
  const config = loadConfig({
    NOVI_SITE_URL: ORIGIN,
    NOVI_DATABASE_URL: "postgres://novi@db.internal/novi",
    NOVI_SECRET_KEY: TEST_KEY.toString("base64"),
  });
  const source = countingState(options.delayMs ?? 200);
  const bus = options.signals === "bus" ? signalBus() : () => noSignals;
  const passwords = createPasswordHasher({ cost: { ln: 4, r: 8, p: 1 } });
  const servers: ClusterServer[] = [];
  const cuts: (() => void)[] = [];
  const startServer = async (): Promise<ClusterServer> => {
    const reach = reachOf(pglite);
    const database = embeddedDatabase(reach.handle);
    cuts.push(reach.cut);
    if (servers.length === 0) await database.migrate();
    const logs = memoryLogger("warn");
    const novi = createApp({
      config,
      db: database.db,
      ready: database.ready,
      engines: [{ driver: createCountingDriver(source), dialect: postgres }],
      connectContext: permissiveContext,
      logger: logs,
      secrets: createSecretBox([TEST_KEY]),
      passwords,
      validateResponses: true,
      cluster: { signals: bus(), timing: { ...FAST_TIMING, ...options.timing } },
      ...(options.runLimits ? { runLimits: options.runLimits } : {}),
    });
    await novi.start();
    const server = { novi, database, logs, dead: false };
    servers.push(server);
    return server;
  };
  for (let index = 0; index < options.servers; index++) await startServer();

  const first = servers[0] as ClusterServer;
  const link = await ensureSetupLink(first.novi.services);
  const token = link?.split("#token=")[1];
  if (!token) throw new Error("No setup link.");
  const admin = new TestClient(first.novi);
  await admin.ok(authRoutes.setup, {
    body: { token, email: "admin@example.com", name: "Ada Admin", password: "correct horse" },
  });
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Warehouse",
      engine: "counting",
      settings: { host: "warehouse" },
      access: "none",
      profiling: false,
      statementLimit: options.statementLimit,
      ...(options.cacheTtlSeconds ? { cacheTtlSeconds: options.cacheTtlSeconds } : {}),
    },
  });
  await first.novi.services.jobs.runDue();
  const { tables } = await admin.ok(metadataRoutes.tables, { params: { id: created.id } });
  const orders = tables.find((table) => table.name === "orders")?.id as string;

  const analysts = await makeGroup(admin, "Analysts");
  const regional = await makeGroup(admin, "Regional");
  const cookies = new Map<Person, string>([["admin", admin.cookie as string]]);
  const people: [Person, string, string[], Record<string, string>][] = [
    ["analyst", "analyst@example.com", [analysts], {}],
    ["emea", "emea@example.com", [regional], { region: "EMEA" }],
    ["apac", "apac@example.com", [regional], { region: "APAC" }],
  ];
  for (const [person, email, groupIds, attributes] of people) {
    const made = await admin.ok(userRoutes.create, { body: { email, name: person, groupIds } });
    const inviteToken = made.invitation.url.split("#token=")[1] as string;
    const client = new TestClient(first.novi);
    await client.ok(authRoutes.completeLink, {
      body: { token: inviteToken, password: "a good password" },
    });
    if (Object.keys(attributes).length > 0) await changePerson(admin, made.user.id, { attributes });
    cookies.set(person, client.cookie as string);
  }
  const data = await admin.ok(permissionRoutes.data, { params: { id: created.id } });
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: created.id },
    body: {
      revision: data.revision,
      grants: [
        {
          groupId: EVERYONE_GROUP_ID,
          datasourceId: created.id,
          scope: { kind: "source" },
          level: "none",
        },
        {
          groupId: analysts,
          datasourceId: created.id,
          scope: { kind: "source" },
          level: "query",
          native: true,
        },
        {
          groupId: regional,
          datasourceId: created.id,
          scope: { kind: "table", tableId: orders },
          level: "query",
          rowPolicy: call("=", [col("region"), attr("region")]),
        },
      ],
    },
  });

  // Counted from here: what setting up asked of the source is not the tests'.
  Object.assign(source, countingState(source.delayMs));

  return {
    servers,
    source,
    datasourceId: created.id,
    client(server, person) {
      const client = new TestClient((servers[server] as ClusterServer).novi);
      client.cookie = cookies.get(person) ?? null;
      return client;
    },
    native: (text) => ({ type: "native", version: 1, datasourceId: created.id, text, tags: [] }),
    byRegion: () => ({
      type: "structured",
      version: 1,
      datasourceId: created.id,
      source: { type: "table", schema: "public", table: "orders" },
      stages: [{ breakouts: [{ name: "region", expr: col("region") }] }],
    }),
    async kill(index) {
      const server = servers[index] as ClusterServer;
      server.dead = true;
      cuts[index]?.();
    },
    async add() {
      await startServer();
      return servers.length - 1;
    },
    async retire(index) {
      const server = servers[index] as ClusterServer;
      if (server.dead) return;
      server.dead = true;
      await server.novi.close();
      cuts[index]?.();
    },
    async stop() {
      for (const server of servers) await server.novi.close();
      await pglite.close();
    },
  };
}
