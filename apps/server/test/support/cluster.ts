import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import {
  attr,
  authRoutes,
  call,
  col,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  type Query,
  type StructuredQuery,
  userRoutes,
} from "@novi/core";
import { type Dialect, postgres } from "@novi/sql";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import pg from "pg";
import { inject } from "vitest";
import { createApp, type NoviApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type Database, type DatabaseHandle, openPostgresDatabase } from "../../src/db/database.ts";
import { embeddedDatabase } from "../../src/db/embedded.ts";
import * as schema from "../../src/db/schema.ts";
import { noSignals, type SignalChannel, type Signals } from "../../src/db/signals.ts";
import type { EngineDefinition } from "../../src/engines.ts";
import { ensureSetupLink } from "../../src/identity/accounts.ts";
import type { ClusterTiming } from "../../src/jobs/servers.ts";
import type { RunLimits } from "../../src/pipeline/limits.ts";
import { SHARES_LOCK_SPACE } from "../../src/pipeline/shares.ts";
import { type Logger, memoryLogger } from "../../src/platform/logger.ts";
import { createPasswordHasher } from "../../src/platform/passwords.ts";
import { createSecretBox } from "../../src/platform/secret-box.ts";
import { reportingStop, type StopStep } from "../../src/platform/stopping.ts";
import { type CountingState, countingState, createCountingDriver } from "./counting-driver.ts";
import { migratedPglite } from "./embedded.ts";
import { permissiveContext } from "./fake-driver.ts";
import {
  changePerson,
  makeGroup,
  ORIGIN,
  PATIENT_DRAWING,
  TEST_KEY,
  TestClient,
} from "./server.ts";
import { AdvisoryLocks, ServerStage, type Stage } from "./stage.ts";
import { tableIdOf } from "./tables.ts";

/**
 * Several Novi servers on one application database, in one process, all
 * reading one slow data source that counts the statements it receives. The
 * database is either of two, by `ClusterOptions.database`:
 *
 * | Database | Each server reaches it through | Signals |
 * | --- | --- | --- |
 * | `pglite` (the default) | A handle of its own on one PGlite, which `kill` cuts | A bus in the process (`bus`), or none (`none`) |
 * | `postgres` | Its own pools on a database made for the cluster on the PostgreSQL server of the run (`POSTGRES_URL`) | `LISTEN` and `NOTIFY` |
 *
 * PGlite runs one statement at a time, and a transaction excludes every
 * other statement of every server, a stricter order than PostgreSQL's;
 * `stage.ts` holds statements and lets transactions interleave to stage
 * what PostgreSQL allows in between. Three servers in one process also
 * share one clock and one event loop.
 *
 * (PGlite served over the wire protocol cannot stand in for PostgreSQL
 * here: its multiplexer interleaves the protocol messages of concurrent
 * connections, so two servers' statements corrupt each other. PostgreSQL
 * mode's own driver is tested over the wire with one connection, in
 * `postgres-mode.test.ts`.)
 *
 * | Person | Data |
 * | --- | --- |
 * | admin | everything |
 * | analyst | `query` and SQL on the source |
 * | emea, apac | `query` on `orders`, limited to their `region` |
 */

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * The PostgreSQL server of the run (`scripts/postgres-test-server.mjs`):
     * the one `NOVI_TEST_POSTGRES_URL` names, or one started for the run;
     * or why there is none.
     */
    postgres: {
      url: string | null;
      /** The folder PostgreSQL's own programs (`pg_dump`, `pg_restore`) are in, where it is known. */
      programs: string | null;
      ca: string | null;
      version: string | null;
      locale: string | null;
      reason: string | null;
    };
  }
}

const provided = inject("postgres");

/**
 * The PostgreSQL server the cluster tests also run on, an administrator's
 * address on it: the server started for the run, or the one
 * `NOVI_TEST_POSTGRES_URL` names. Null without either; the reason is printed.
 */
export const POSTGRES_URL: string | null = provided.url;
/** The folder of PostgreSQL's own programs on this machine, for a test that runs them; null without one. */
export const POSTGRES_PROGRAMS: string | null = provided.programs;
if (POSTGRES_URL === null) console.warn(provided.reason);

/** The title of a block of tests on the PostgreSQL server, saying when it is skipped. */
export const ON_POSTGRES =
  POSTGRES_URL === null
    ? "on a PostgreSQL server (skipped: none could be started; docs/running.md says how to get one)"
    : "on a PostgreSQL server";

/** The databases the cluster tests run on here: PGlite, and PostgreSQL when a server is named. */
export const CLUSTER_DATABASES: readonly ClusterDatabaseKind[] =
  POSTGRES_URL === null ? ["pglite"] : ["pglite", "postgres"];

/**
 * The one database for tests of several servers whose faults show on either:
 * PostgreSQL where the run has a server, as an installation of several
 * servers has, and PGlite where it has none. A test that holds one server's
 * statement (`stage.ts`) names PGlite itself.
 */
export const CLUSTER_DATABASE: ClusterDatabaseKind = POSTGRES_URL === null ? "pglite" : "postgres";

export type ClusterDatabaseKind = "pglite" | "postgres";

export interface ClusterServer {
  novi: NoviApp;
  database: DatabaseHandle;
  /** How the database lists its connections, each name starting so (PostgreSQL only). */
  name: string | null;
  /** What holds its statements (PGlite only). */
  stage: Stage;
  /** Its signals to the others, and theirs to it. */
  signals: Signals;
  logs: ReturnType<typeof memoryLogger>;
  /** Whether it was killed or retired: it no longer reaches the database. */
  dead: boolean;
}

/** A server's way to the database, and what ends it. */
interface Reach {
  database: DatabaseHandle;
  name: string | null;
  signals: Signals;
  stage: Stage;
  /** Ends every connection of the server at once: each statement it sends afterwards fails. */
  cut(): Promise<void>;
  /** Closes what the server opened, once it has stopped. */
  close(step?: StopStep): Promise<void>;
}

/** Where the cluster's servers keep their shared rows. */
interface ClusterDatabase {
  kind: ClusterDatabaseKind;
  /** Where another process reaches it (PostgreSQL only). */
  url: string | null;
  /** The test's own way in, to look at rows; never cut. */
  db: Database;
  /** Advisory locks of interleaved transactions (PGlite in interleaved mode only). */
  locks: AdvisoryLocks | null;
  migrate(): Promise<void>;
  open(index: number, logger: Logger): Promise<Reach>;
  close(step: StopStep): Promise<void>;
}

const EMPTY_RESULT = { rows: [], fields: [], affectedRows: 0 };

/** The question every statement through a cut handle answers. */
const gone = () => Promise.reject(new Error("Connection terminated: the server is gone."));

/**
 * A server's own way to the shared PGlite: its statements pass its stage,
 * and once `cut` every statement it sends fails, as on a connection that
 * is gone. With `locks`, its transactions interleave (`stage.ts`).
 */
function reachOf(
  client: PGlite,
  stage: ServerStage,
  locks: AdvisoryLocks | null,
): { handle: PGlite; cut(): void } {
  let cut = false;
  const where = () => new Error().stack ?? "";
  const send = async <T>(text: string, work: () => Promise<T>): Promise<T> => {
    await stage.before(text, () => "");
    if (cut) return gone();
    return work();
  };
  type Query = (text: string, params?: unknown[], options?: unknown) => Promise<unknown>;
  type Exec = (text: string, options?: unknown) => Promise<unknown>;
  /** A transaction's statements, each passing the stage. */
  const staged = (tx: { query: Query; exec: Exec }) => ({
    ...tx,
    query: (text: string, params?: unknown[], options?: unknown) =>
      send(text, () => tx.query(text, params, options)),
    exec: (text: string, options?: unknown) => send(text, () => tx.exec(text, options)),
  });
  const interleaved = async (callback: (tx: unknown) => Promise<unknown>) => {
    const held: (() => void)[] = [];
    let lockTimeoutMs = 0;
    let closed = false;
    const query: Query = (text, params, options) =>
      send(text, async () => {
        const lowered = text.trimStart().toLowerCase();
        if (lowered.startsWith("set transaction")) return EMPTY_RESULT;
        if (lowered.includes("set_config('lock_timeout'")) {
          lockTimeoutMs = Number(params?.[0] ?? 0);
          return EMPTY_RESULT;
        }
        if (lowered.includes("pg_advisory_xact_lock(")) {
          held.push(
            await (locks as AdvisoryLocks).acquire(JSON.stringify(params ?? []), lockTimeoutMs),
          );
          return EMPTY_RESULT;
        }
        return client.query(text, params as never, options as never);
      });
    const tx = {
      query,
      exec: (text: string, options?: unknown) =>
        send(text, () => client.exec(text, options as never)),
      sql: () => {
        throw new Error("Interleaved transactions take query and exec only.");
      },
      rollback: async () => {
        closed = true;
      },
      get closed() {
        return closed;
      },
    };
    try {
      return await callback(tx);
    } finally {
      closed = true;
      for (const release of held) release();
    }
  };
  const handle = new Proxy(client, {
    get(target, property) {
      if (property === "close") return async () => {};
      if (property === "query") {
        return (text: string, params?: unknown[], options?: unknown) =>
          send(text, () => target.query(text, params as never, options as never));
      }
      if (property === "exec") {
        return (text: string, options?: unknown) =>
          send(text, () => target.exec(text, options as never));
      }
      if (property === "sql") {
        return (...args: unknown[]) =>
          cut ? gone() : (target.sql as (...a: unknown[]) => unknown).apply(target, args);
      }
      if (property === "transaction") {
        return async (callback: (tx: unknown) => Promise<unknown>) => {
          await stage.before("begin", where);
          if (cut) return gone();
          if (locks !== null) return interleaved(callback);
          return target.transaction((tx) => callback(staged(tx as never)));
        };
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

/** One PGlite in the process, which every server reaches through a handle of its own. */
export async function pgliteDatabase(
  signals: "bus" | "none",
  transactions: "serial" | "interleaved",
): Promise<ClusterDatabase> {
  const pglite = await migratedPglite();
  const bus = signals === "bus" ? signalBus() : () => noSignals;
  const locks = transactions === "interleaved" ? new AdvisoryLocks() : null;
  return {
    kind: "pglite",
    url: null,
    db: drizzlePglite({ client: pglite, schema }) as unknown as Database,
    locks,
    migrate: () => embeddedDatabase(pglite).migrate(),
    async open() {
      const stage = new ServerStage();
      const reach = reachOf(pglite, stage, locks);
      return {
        database: embeddedDatabase(reach.handle),
        name: null,
        signals: bus(),
        stage,
        cut: async () => reach.cut(),
        close: async () => reach.cut(),
      };
    },
    close(step) {
      step("test PGlite database");
      return pglite.close();
    },
  };
}

const noStage: Stage = {
  hold() {
    throw new Error(
      "Statements are held on PGlite only; a PostgreSQL server interleaves them itself.",
    );
  },
};

/**
 * A database of its own on the PostgreSQL server at `url`, dropped when the
 * cluster stops. Servers listen for each other's signals unless `signals` is
 * `none`: then they only poll, as behind a pooler that does not let
 * `LISTEN` through.
 */
async function postgresDatabase(
  url: string,
  signals?: "bus" | "none",
  defaultIsolation?: ClusterOptions["defaultIsolation"],
): Promise<ClusterDatabase> {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const name = `novi_test_${randomBytes(6).toString("hex")}`;
  // The names are made here of letters and digits; quoted as identifiers all the same.
  await admin.query(`create database "${name}" template "${inject("template").postgres}"`);
  if (defaultIsolation !== undefined) {
    // One of three fixed words, checked here: a setting's value cannot be a bound parameter.
    if (!["read committed", "repeatable read", "serializable"].includes(defaultIsolation)) {
      throw new Error("Not an isolation level.");
    }
    await admin.query(
      `alter database "${name}" set default_transaction_isolation = '${defaultIsolation}'`,
    );
  }
  const target = new URL(url);
  target.pathname = `/${name}`;
  const own = await openPostgresDatabase(target.toString(), { poolSize: 2, name: `${name}-test` });
  const terminate = (prefix: string) =>
    admin.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and application_name like $2",
      [name, `${prefix}%`],
    );
  return {
    kind: "postgres",
    url: target.toString(),
    db: own.db,
    locks: null,
    migrate: () => own.migrate(),
    async open(index, logger) {
      const serverName = `${name}-${index}`;
      const database = await openPostgresDatabase(target.toString(), {
        poolSize: 4,
        logger,
        name: serverName,
      });
      const listening = signals === "none" ? noSignals : database.signals(logger);
      let closed = false;
      const close = async (step?: StopStep) => {
        if (closed) return;
        closed = true;
        step?.("PostgreSQL notification listener");
        await listening.close();
        await database.close(step);
      };
      return {
        database,
        name: serverName,
        signals: listening,
        stage: noStage,
        async cut() {
          await terminate(serverName);
          await close().catch(() => undefined);
        },
        close,
      };
    },
    async close(step) {
      await own.close(step);
      step("dropping the test database");
      await admin.query(`drop database if exists "${name}" with (force)`);
      step("PostgreSQL test administrator");
      await admin.end();
    },
  };
}

export type Person = "admin" | "analyst" | "emea" | "apac";

export interface Cluster {
  kind: ClusterDatabaseKind;
  /** Where another process reaches the database (PostgreSQL only). */
  url: string | null;
  servers: ClusterServer[];
  /** The test's own way into the database, to look at rows. */
  db: Database;
  /**
   * Takes the source's lock as a session stuck inside a rebalance would
   * (interleaved transactions on PGlite only); returns what gives it back.
   */
  holdSourceLock(): Promise<() => void>;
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
  /** The database the servers share: PGlite unless given. */
  database?: ClusterDatabaseKind;
  /**
   * On PGlite: `serial` (the default), each transaction excluding every
   * other statement; `interleaved`, as under read committed (`stage.ts`).
   */
  transactions?: "serial" | "interleaved";
  /**
   * On PostgreSQL: the database's `default_transaction_isolation`, for every
   * server's sessions; the server's own default unless given.
   */
  defaultIsolation?: "read committed" | "repeatable read" | "serializable";
  /** The data source's statement limit. */
  statementLimit: number;
  delayMs?: number;
  timing?: Partial<ClusterTiming>;
  runLimits?: Partial<RunLimits>;
  /** Each server's heap, in bytes, in order; one with none has as much as its limits need. */
  heapBytes?: readonly (number | undefined)[];
  /**
   * `bus`: signals reach every server, as `LISTEN` would; `none`: servers
   * only poll. On PostgreSQL servers listen unless this is `none`.
   */
  signals?: "bus" | "none";
  /** Seconds the source caches results; none when absent. */
  cacheTtlSeconds?: number;
  /** How the source's statements are written: PostgreSQL's dialect unless given. */
  dialect?: Dialect;
  /** Engines every server offers beside the counting one. */
  engines?: readonly EngineDefinition[];
  /** Settings every server reads from its environment, beside the cluster's own. */
  env?: Record<string, string>;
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
  const kind = options.database ?? "pglite";
  if (kind === "postgres" && POSTGRES_URL === null) {
    throw new Error(provided.reason ?? "No PostgreSQL server for the cluster.");
  }
  const shared =
    kind === "postgres"
      ? await postgresDatabase(POSTGRES_URL as string, options.signals, options.defaultIsolation)
      : await pgliteDatabase(options.signals ?? "none", options.transactions ?? "serial");
  await shared.migrate();
  const config = loadConfig({
    NOVI_SITE_URL: ORIGIN,
    ...options.env,
    NOVI_DATABASE_URL: "postgres://novi@db.internal/novi",
    NOVI_SECRET_KEY: TEST_KEY.toString("base64"),
  });
  const source = countingState(options.delayMs ?? 200);
  const passwords = createPasswordHasher({ cost: { ln: 4, r: 8, p: 1 } });
  const servers: ClusterServer[] = [];
  const reaches: Reach[] = [];
  const startServer = async (): Promise<ClusterServer> => {
    const logs = memoryLogger("warn");
    const reach = await shared.open(servers.length, logs);
    reaches.push(reach);
    const { database } = reach;
    const novi = createApp({
      config,
      db: database.db,
      ready: database.ready,
      engines: [
        { driver: createCountingDriver(source), dialect: options.dialect ?? postgres },
        ...(options.engines ?? []),
      ],
      connectContext: permissiveContext,
      logger: logs,
      secrets: createSecretBox([TEST_KEY]),
      passwords,
      validateResponses: true,
      drawing: PATIENT_DRAWING,
      signals: reach.signals,
      cluster: {
        heartbeat: database.heartbeat,
        timing: { ...FAST_TIMING, ...options.timing },
      },
      ...(options.runLimits ? { runLimits: options.runLimits } : {}),
      heapBytes: options.heapBytes?.[servers.length],
    });
    await novi.start();
    const server = {
      novi,
      database,
      name: reach.name,
      stage: reach.stage,
      signals: reach.signals,
      logs,
      dead: false,
    };
    servers.push(server);
    return server;
  };
  for (let index = 0; index < options.servers; index++) await startServer();

  const first = servers[0] as ClusterServer;
  const link = await ensureSetupLink(first.novi.services);
  const token = link?.split("#token=")[1];
  if (!token) throw new Error("No setup link.");
  const { origin } = config.site;
  const admin = new TestClient(first.novi, { origin });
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
  const orders = await tableIdOf(admin, created.id, "orders");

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
    const inviteToken = made.invitation?.url.split("#token=")[1] ?? "";
    const client = new TestClient(first.novi, { origin });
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

  // A timeout in afterEach must show the pending component in the test
  // output, even when the test cannot read its in-memory log again.
  const stopServer = (server: ClusterServer, index: number) =>
    reportingStop(
      {
        warn(message, fields) {
          server.logs.warn(message, fields);
          console.warn(message, { server: index, ...fields });
        },
      },
      async (step) => {
        await server.novi.close(step);
        await reaches[index]?.close(step);
      },
    );

  // Counted from here: what setting up asked of the source is not the tests'.
  Object.assign(source, countingState(source.delayMs));

  return {
    kind,
    url: shared.url,
    servers,
    db: shared.db,
    async holdSourceLock() {
      if (shared.locks === null) {
        throw new Error("The source's lock is held by a test on interleaved PGlite only.");
      }
      return shared.locks.acquire(JSON.stringify([SHARES_LOCK_SPACE, created.id]), 0);
    },
    source,
    datasourceId: created.id,
    client(server, person) {
      const client = new TestClient((servers[server] as ClusterServer).novi, { origin });
      client.cookie = cookies.get(person) ?? null;
      client.password = person === "admin" ? "correct horse" : "a good password";
      return client;
    },
    native: (text) => ({
      type: "native",
      version: 1,
      datasourceId: created.id,
      language: "sql",
      text,
      tags: [],
    }),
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
      await reaches[index]?.cut();
    },
    async add() {
      await startServer();
      return servers.length - 1;
    },
    async retire(index) {
      const server = servers[index] as ClusterServer;
      if (server.dead) return;
      server.dead = true;
      await stopServer(server, index);
    },
    async stop() {
      for (const [index, server] of servers.entries()) {
        await stopServer(server, index);
      }
      await reportingStop(
        { warn: (message, fields) => console.warn(message, { server: "test", ...fields }) },
        (step) => shared.close(step),
      );
    },
  };
}
