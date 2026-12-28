import { join } from "node:path";
import { createSyncedKindRegistry } from "@novi/connectors";
import { isNoviError, NoviError, newId } from "@novi/core";
import type { FunctionRegistry } from "@novi/query";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { publicSettings, warnClosedLinks } from "./access/public-links.ts";
import { type AppDocumentOptions, createAppDocuments } from "./agents/authorization/documents.ts";
import { mountAuthorization } from "./agents/authorization/endpoints.ts";
import { builtinTools } from "./agents/builtin.ts";
import { mountMcp } from "./agents/mcp.ts";
import { createToolRegistry, type ToolRegistry } from "./agents/registry.ts";
import {
  builtinChannels,
  type ChannelRegistry,
  createChannelRegistry,
} from "./channels/registry.ts";
import type { Config } from "./config.ts";
import { type ConnectContextFactory, createConnectionManager } from "./datasources/connections.ts";
import { SYNC_JOB_TIMEOUT_MS } from "./datasources/sync.ts";
import { type Database, OLDER_SERVER_MESSAGE, type Readiness } from "./db/database.ts";
import { momentaryFailure } from "./db/errors.ts";
import { createSchemaWatch } from "./db/schema-watch.ts";
import { noSignals, type Signals } from "./db/signals.ts";
import { createEngineRegistry, type EngineDefinition } from "./engines.ts";
import { createAddressList, createAddressResolver, peerAddress } from "./http/client-address.ts";
import { loggedPath } from "./http/logged-path.ts";
import { type AppEnv, createRouter } from "./http/router.ts";
import { crossSiteCheck, securityHeaders } from "./http/security.ts";
import { mountWebApp } from "./http/web.ts";
import { builtinSignInProviders } from "./identity/builtin.ts";
import { createSignInRegistry, type SignInRegistry } from "./identity/providers.ts";
import { mountSignInCallback } from "./identity/redirect.ts";
import { registerIdentityRoutes } from "./identity/routes.ts";
import { createJobQueue } from "./jobs/queue.ts";
import { giveUpClaims } from "./jobs/schedule.ts";
import { type ClusterTiming, createMembership } from "./jobs/servers.ts";
import { registerModules } from "./modules.ts";
import type { RunLimits } from "./pipeline/limits.ts";
import { createPipeline } from "./pipeline/pipeline.ts";
import { DEFAULT_STATEMENT_LIMIT } from "./pipeline/shares.ts";
import { type Clock, systemClock } from "./platform/clock.ts";
import type { Logger } from "./platform/logger.ts";
import { createPasswordHasher, type PasswordHasher } from "./platform/passwords.ts";
import type { SecretBox } from "./platform/secret-box.ts";
import { reportingStop, type StopStep } from "./platform/stopping.ts";
import { readBaseMap } from "./services/settings.ts";
import type { Services } from "./services.ts";
import { DRAWING_LIMITS, type DrawingLimits } from "./subscriptions/pictures.ts";
import { mountOneClick } from "./subscriptions/routes.ts";
import { BUILTIN_VISUALIZATIONS } from "./subscriptions/visualizations.ts";

/**
 * The HTTP application, built from its dependencies so that tests can build
 * one over an in-memory database and call `app.request()`.
 */

export interface AppDependencies {
  config: Config;
  db: Database;
  /** Whether the database answers and has this release's schema. */
  ready: () => Promise<Readiness>;
  /**
   * The engines data sources may use (`builtinEngines()`, and any a build
   * adds), registered in this order.
   */
  engines: readonly EngineDefinition[];
  /** The functions questions may call; Novi's own (`createFunctions()` of `@novi/sql`) when absent. */
  functions?: FunctionRegistry | undefined;
  /** The module that lists the visualizations reports are drawn with; Novi's own when absent. */
  visualizations?: URL | undefined;
  /** How long a report waits for the thread that draws its charts (tests lengthen it). */
  drawing?: DrawingLimits;
  /** Limits of query runs beyond those configuration sets (tests lower them). */
  runLimits?: Partial<RunLimits>;
  /** The heap the results this process holds must fit, in bytes; not looked at when absent. */
  heapBytes?: number | undefined;
  connectContext: ConnectContextFactory;
  logger: Logger;
  secrets: SecretBox;
  clock?: Clock;
  passwords?: PasswordHasher;
  /** The sign-in providers. Novi's own (`builtinSignInProviders()`) are added where it has none of their kind. */
  signIn?: SignInRegistry | undefined;
  /** The channels reports go out by; Novi's own (`builtinChannels()`) when absent. */
  channels?: ChannelRegistry | undefined;
  /** The tools agents may call; Novi's own (`builtinTools()`) when absent. */
  tools?: ToolRegistry | undefined;
  /** Where the documents apps are identified by may be read beside public addresses (tests). */
  appDocuments?: Pick<AppDocumentOptions, "loopback" | "lookup" | "timeoutMs"> | undefined;
  /** The built web app to serve; nothing is served when null or missing. */
  webDist?: string | null;
  /** Check each response against its contract (tests). */
  validateResponses?: boolean;
  /**
   * What tells this server of work queued on its database, and of the other
   * servers' changes there (the caller closes it after `close`). Without it
   * the server looks for both on its own.
   */
  signals?: Signals | undefined;
  /**
   * Sharing query work with the other servers on the same PostgreSQL
   * database: how they keep time (tests shorten it), and the connection the
   * heartbeat is written on (`DatabaseHandle.heartbeat`; `db` when absent).
   * Absent or null for a server alone, as in embedded mode.
   */
  cluster?: {
    timing?: Partial<ClusterTiming>;
    heartbeat?: Database;
  } | null;
}

export interface NoviApp {
  app: Hono<AppEnv>;
  services: Services;
  /**
   * Joins the other servers on the database (its heartbeat), before it
   * serves; nothing to do for a server alone.
   */
  start(): Promise<void>;
  /**
   * Answers not ready from now on, and serves as before: stopping calls it
   * as the signal arrives, so a load balancer sends no one new.
   */
  unready(): void;
  /**
   * Cancels every run and download, so that their streams end, and refuses
   * new ones. Stopping calls it before closing the listener, which waits
   * for open streams.
   */
  cancel(): void;
  /**
   * Cancels (if not done yet), stops background work, gives back what it
   * holds for other servers (its claims, its places once its statements
   * ended, its row), and closes data source pools; the database is the
   * caller's.
   */
  close(step?: StopStep): Promise<void>;
}

export function createApp(deps: AppDependencies): NoviApp {
  const clock = deps.clock ?? systemClock;
  const signIn = deps.signIn ?? createSignInRegistry();
  const engines = createEngineRegistry(deps.engines);
  const syncedKinds = createSyncedKindRegistry(
    engines.list().flatMap((engine) => (engine.synced ? [engine.synced] : [])),
  );
  // The built-in providers, where a registry given does not have its own of that kind.
  for (const provider of builtinSignInProviders()) {
    const present = provider.shape === "password" ? signIn.password() : signIn.kind(provider.type);
    if (!present) signIn.register(provider);
  }
  const cluster = deps.cluster ?? null;
  const signals = deps.signals ?? noSignals;
  const membership =
    cluster === null
      ? null
      : createMembership({
          db: deps.db,
          ...(cluster.heartbeat ? { heartbeat: cluster.heartbeat } : {}),
          logger: deps.logger,
          ...(cluster.timing ? { timing: cluster.timing } : {}),
        });
  const pipeline = createPipeline(
    { ...deps.config.queries, ...deps.runLimits },
    membership === null || cluster === null
      ? null
      : {
          db: deps.db,
          membership,
          signals,
          secrets: deps.secrets,
          logger: deps.logger,
          clock,
          limitOf: (engine, statementLimit) =>
            statementLimit ??
            engines.get(engine)?.driver.defaultStatementLimit ??
            DEFAULT_STATEMENT_LIMIT,
        },
    deps.functions,
    deps.heapBytes,
  );
  /** Whether stopping has begun: readiness answers not ready from then on. */
  let stopping = false;
  const services: Services = {
    config: deps.config,
    db: deps.db,
    clock,
    logger: deps.logger,
    secrets: deps.secrets,
    passwords: deps.passwords ?? createPasswordHasher(),
    engines,
    syncedKinds,
    pipeline,
    connections: createConnectionManager({
      clock,
      db: deps.db,
      secrets: deps.secrets,
      engines,
      connectContext: deps.connectContext,
      logger: deps.logger,
      workRoot: join(deps.config.dataDir, "work"),
      synced: {
        folder: deps.config.syncDir,
        loopbackHttp: deps.config.syncLoopbackHttp,
        serverCredentials: deps.config.syncServerCredentials,
      },
      // The longest a use of a pool may last: a run, a download, or a sync pass, with a margin.
      retireAfterMs:
        Math.max(
          pipeline.limits.timeoutMs,
          pipeline.limits.downloadTimeoutMs,
          SYNC_JOB_TIMEOUT_MS,
        ) + 60_000,
    }),
    jobs: createJobQueue({
      db: deps.db,
      clock: deps.clock,
      logger: deps.logger,
      ready: deps.ready,
      signals,
    }),
    signIn,
    channels:
      deps.channels ??
      createChannelRegistry(builtinChannels({ allowedHosts: deps.config.allowedHosts })),
    tools: deps.tools ?? createToolRegistry(builtinTools()),
    appDocuments: createAppDocuments({
      ...deps.appDocuments,
      allowedHosts: deps.config.allowedHosts,
      site: deps.config.site.origin,
      clock,
      logger: deps.logger,
    }),
    visualizations: deps.visualizations ?? BUILTIN_VISUALIZATIONS,
    drawing: deps.drawing ?? DRAWING_LIMITS,
    membership,
    ready: async () =>
      stopping ? { ok: false as const, reason: "This server is stopping." } : deps.ready(),
    schema: createSchemaWatch(deps.ready, deps.logger),
    validateResponses: deps.validateResponses ?? false,
  };

  const app = new Hono<AppEnv>();
  const clientAddress = createAddressResolver(deps.config.trustedProxies);
  const isSignInProxy = createAddressList(deps.config.signInProxies);

  app.use("*", async (c, next) => {
    const started = performance.now();
    const requestId = newId();
    const peer = peerAddress(c.env);
    c.set("request", {
      requestId,
      ipAddress: clientAddress(peer, c.req.header("x-forwarded-for")),
      userAgent: c.req.header("user-agent") ?? null,
    });
    c.set("fromSignInProxy", isSignInProxy(peer));
    await next();
    c.res.headers.set("X-Request-Id", requestId);
    if (c.req.path.startsWith("/api/")) c.res.headers.set("Cache-Control", "no-store");
    const auth = await c.get("auth")?.catch(() => null);
    const level = c.req.path.startsWith("/api/v1/health/") ? "debug" : "info";
    services.logger[level]("request", {
      requestId,
      method: c.req.method,
      path: loggedPath(c.req),
      status: c.res.status,
      durationMs: Math.round(performance.now() - started),
      userId: auth?.subject.userId,
    });
  });
  app.use("*", securityHeaders(deps.config));
  const router = createRouter(app, services);
  app.use("/api/*", crossSiteCheck(deps.config));
  // A server whose database a newer release upgraded serves nothing but its health: not
  // its API, nor its agents' endpoint and its sign-ins, which read and write the database
  // too (in plain words there, which their callers show as they are).
  app.use("/api/*", async (c, next) => {
    if (services.schema.needs() !== null && !c.req.path.startsWith("/api/v1/health/")) {
      throw new NoviError("unavailable", OLDER_SERVER_MESSAGE);
    }
    await next();
  });
  for (const path of ["/mcp", "/oauth/*", "/auth/*", "/unsubscribe"]) {
    app.use(path, async (c, next) => {
      if (services.schema.needs() !== null) return c.text(OLDER_SERVER_MESSAGE, 503);
      await next();
    });
  }

  mountOneClick(app, services);
  registerIdentityRoutes(router, services);
  registerModules(router, services);

  app.all("/api/*", () => {
    throw new NoviError("not-found", "There is no such API route.");
  });
  // Before the web app, whose pages answer every other path.
  const mcp = mountMcp(app, services);
  mountAuthorization(app, services);
  mountSignInCallback(app, services);
  mountWebApp(app, deps.webDist ?? null, {
    frameSites: async () => (await publicSettings(services.db)).origins,
    baseMap: async () => {
      if (services.schema.needs() !== null) return null;
      return readBaseMap(deps.db, deps.config);
    },
  });

  app.notFound((c) => c.text("Not found", 404));
  app.onError((error, c) => {
    let failure: NoviError;
    if (isNoviError(error)) {
      failure = error;
    } else if (error instanceof HTTPException && error.status < 500) {
      failure = new NoviError("invalid-request", "The request could not be read.");
    } else {
      const requestId = c.get("request")?.requestId;
      // A passing moment of the application database (a lost connection, a wait that ran
      // out) is answered "try again", not as a fault of the server.
      const momentary = momentaryFailure(error);
      if (momentary !== null) {
        services.logger.warn(
          "A request could not finish: the application database was busy, or a connection to it was lost.",
          { requestId, path: loggedPath(c.req), error },
        );
        failure = momentary;
      } else {
        services.logger.error("A request failed.", { requestId, path: loggedPath(c.req), error });
        failure = new NoviError(
          "internal",
          `Something went wrong on the server. The error was logged${requestId ? ` with request id ${requestId}` : ""}.`,
        );
      }
    }
    if (c.req.path.startsWith("/api/v1/public/") && failure.code === "rate-limited") {
      c.header("Retry-After", String(failure.details?.retryAfterSeconds ?? 60));
    }
    return c.json(failure.toBody(), failure.status as ContentfulStatusCode);
  });

  async function close(step: StopStep) {
    services.schema.stop();
    services.pipeline.cancel();
    step("job runner");
    await services.jobs.stop(step);
    step("query pipeline");
    await services.pipeline.stop(step);
    step("server heartbeat and membership");
    await membership?.stop();
    step("data source connections");
    await services.connections.closeAll(step);
    step("MCP sessions");
    await mcp.close();
  }

  return {
    app,
    services,
    async start() {
      await warnClosedLinks(services);
      services.schema.start();
      if (membership === null) await giveUpClaims(services);
      else await membership.start();
      await pipeline.limitChanges.start();
    },
    unready() {
      stopping = true;
    },
    cancel() {
      stopping = true;
      services.pipeline.cancel();
    },
    close: (step) => (step ? close(step) : reportingStop(services.logger, close)),
  };
}
