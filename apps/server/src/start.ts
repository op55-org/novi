import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { createAdaptorServer, type ServerType } from "@hono/node-server";
import { createConnectContext, memoryLimit } from "@novi/connectors";
import { isNoviError, NoviError } from "@novi/core";
import { BUILTIN_FUNCTIONS, createFunctionRegistry, type FunctionRegistry } from "@novi/query";
import { sql } from "drizzle-orm";
import { builtinTools } from "./agents/builtin.ts";
import { type AnyTool, createToolRegistry } from "./agents/registry.ts";
import { type AppDependencies, createApp, type NoviApp } from "./app.ts";
import {
  builtinChannels,
  type Channel,
  type ChannelRules,
  createChannelRegistry,
} from "./channels/registry.ts";
import {
  askedLogLevel,
  type Config,
  ConfigError,
  hideFolders,
  loadConfig,
  mayHoldSecret,
  type UnknownSettings,
  unknownSettings,
} from "./config.ts";
import type { ConnectContextFactory } from "./datasources/connections.ts";
import { ensureSampleDatasource } from "./datasources/sample.ts";
import { claimSyncFolder } from "./datasources/sync-folder.ts";
import { databaseFailure, RELEASE, SchemaError } from "./db/database.ts";
import type { Signals } from "./db/signals.ts";
import { builtinEngines, type EngineDefinition } from "./engines.ts";
import { createRemainderHandler } from "./http/remainder.ts";
import { DEFAULT_WEB_DIST } from "./http/web.ts";
import { ensureSetupLink, recoveryLink } from "./identity/accounts.ts";
import { builtinSignInProviders } from "./identity/builtin.ts";
import { createSignInRegistry, type SignInProvider } from "./identity/providers.ts";
import { offered, PARTS } from "./offered.ts";
import { type RunLimits, resolveRunLimits } from "./pipeline/limits.ts";
import { createLogger, type Logger } from "./platform/logger.ts";
import { createSecretBox } from "./platform/secret-box.ts";
import { reportingStop } from "./platform/stopping.ts";
import { openRuntime, type Runtime } from "./runtime.ts";
import { unreadableSecrets } from "./services/stored-secrets.ts";
import { StartError } from "./start-error.ts";
import { fileFailure, listenFailure, ownWords, saysEnough, startStep } from "./starting.ts";
import { loadVisualizations } from "./subscriptions/visualizations.ts";

/**
 * Starting the server: the commands of `main.ts`, for any set of engines,
 * functions, visualizations, tools, channels, and sign-in providers. Novi's
 * own entry point starts it with the built-in ones; a build that adds its
 * own calls `startNovi` with those too (docs/extending.md, "A build of
 * one's own").
 *
 * ```sh
 * node src/main.ts                       # serve (the default)
 * node src/main.ts migrate               # apply migrations and exit
 * node src/main.ts recovery-link <email> # print a password reset link for a locked-out person
 * ```
 */

/**
 * What the server starts with. Each list is the whole of what the server
 * offers of its kind, Novi's own spread first; a kind left out is Novi's own
 * alone.
 */
export interface StartOptions {
  /** The engines data sources may use, in the order the admin screen lists them. */
  engines: readonly EngineDefinition[];
  /** The functions questions may call: `createFunctions([...])` of `@novi/sql`, which holds Novi's own. */
  functions?: FunctionRegistry | undefined;
  /**
   * The module whose default export lists the visualizations reports are
   * drawn with: `new URL("./visualizations.ts", import.meta.url)`. A module,
   * not a list, since charts are drawn in a thread that shares no objects.
   */
  visualizations?: URL | undefined;
  /** The tools agents may call, in the order clients list them. */
  tools?: readonly AnyTool[] | undefined;
  /** Makes the channels reports go out by, given the operator's rules for what they may reach. */
  channels?: ((rules: ChannelRules) => readonly Channel[]) | undefined;
  /**
   * The ways to sign in. Passwords and Novi's other kinds are there whether
   * listed or not: accounts and providers already set up need them.
   */
  signInProviders?: readonly SignInProvider[] | undefined;
  /** The folder of the built web app to serve; Novi's own when absent. */
  webDist?: URL | undefined;
  /** How often the server looks for background work that is due, in milliseconds; every five seconds when absent. */
  jobPollMs?: number | undefined;
}

/**
 * What the app is made with of what a build adds, each kind as the registry
 * the server uses everywhere. Refuses a part that takes a name of Novi's
 * own, or one another part has (`offered`).
 */
function registriesOf(
  options: StartOptions,
  config: Config,
): Pick<
  AppDependencies,
  "engines" | "functions" | "visualizations" | "tools" | "channels" | "signIn"
> {
  const { engines, functions, visualizations, tools, channels, signInProviders } = options;
  const rules: ChannelRules = { allowedHosts: config.allowedHosts };
  return {
    engines: offered(PARTS.engine, engines, builtinEngines()),
    functions:
      functions &&
      createFunctionRegistry(offered(PARTS.function, functions.list(), BUILTIN_FUNCTIONS)),
    visualizations,
    tools: tools && createToolRegistry(offered(PARTS.tool, tools, builtinTools())),
    channels:
      channels &&
      createChannelRegistry(offered(PARTS.channel, channels(rules), builtinChannels(rules))),
    signIn:
      signInProviders &&
      createSignInRegistry(
        offered(PARTS.signInProvider, signInProviders, builtinSignInProviders()),
      ),
  };
}

/**
 * What drivers may reach: the hosts in `NOVI_ALLOWED_HOSTS`, and files under
 * the data directory's `files` folder and the folders in `NOVI_FILE_ROOTS`,
 * never the rest of the data directory unless a root names a folder in it,
 * nor, wherever they are and whatever root names them, the folders of
 * copies and uploads: a data source on a file there would read past the
 * access rules of the source it belongs to.
 */
export const connectContextOf =
  (config: Config): ConnectContextFactory =>
  ({ sourceTimeZone, session, languages }) =>
    createConnectContext({
      allowedHosts: config.allowedHosts,
      fileRoots: [config.filesDir, ...config.fileRoots],
      deniedDirectories: [config.dataDir],
      privateDirectories: [
        config.syncDir,
        ...(config.syncWorkDir === null ? [] : [config.syncWorkDir]),
      ],
      ownFiles: config.filesDir,
      sourceTimeZone,
      session,
      languages,
    });

/**
 * Reaches the application database and brings it to this release's schema,
 * each step saying in an operator's words what failed. Refuses a database
 * this release does not match.
 */
async function prepareDatabase(runtime: Runtime): Promise<void> {
  if (runtime.database.mode === "postgres") {
    await startStep(
      {
        doing: `connecting to ${runtime.where}`,
        cause: databaseFailure,
        left: "Nothing was changed.",
      },
      () => runtime.database.db.execute(sql`select 1`),
    );
  }
  await startStep(
    {
      doing: `bringing ${runtime.where} up to date`,
      cause: databaseFailure,
      left: "The database was left as it was: nothing of this upgrade was kept. Fix the cause and start Novi again.",
    },
    () => runtime.database.migrate(),
  );
  const schema = await runtime.database.ready();
  if (schema.ok) return;
  if (schema.needs) throw new SchemaError(schema.reason);
  throw new StartError(
    `Novi could not start: checking the schema of ${runtime.where} failed: ${schema.reason} Nothing was changed.`,
  );
}

/**
 * Node allows 15 seconds for headers and 30 for the entire request, checked
 * each second. The largest body Novi accepts is 4 MiB (4,194,304 bytes),
 * including a whole upload part. A request still waiting for input at the
 * deadline gets a 408 and closes. Early answers have their own shorter
 * allowance for discarding input. A long answer streams for as long as it runs.
 */
export const HTTP_TIMING = {
  headersTimeout: 15_000,
  requestTimeout: 30_000,
  connectionsCheckingInterval: 1_000,
} as const;

/**
 * How long an idle connection is kept: longer than a proxy keeps it (two
 * minutes at the load balancer of `deploy/aws`), so the proxy closes it and
 * not Novi. A server that closes first can do so just as the proxy sends the
 * next request on it, which the person is told as a 502.
 */
export const KEEP_ALIVE_MS = 130_000;

/** How long Node waits for a request to arrive, and how often it checks. */
export type HttpTiming = { [K in keyof typeof HTTP_TIMING]: number };

/** Novi's HTTP server for `fetch`, with the bounds of `timing` on how long a request may take to arrive. */
export function createHttpServer(
  fetch: NoviApp["app"]["fetch"],
  timing: HttpTiming = HTTP_TIMING,
): ServerType {
  const finish = createRemainderHandler();
  return createAdaptorServer({
    serverOptions: { ...timing, keepAliveTimeout: KEEP_ALIVE_MS },
    // Novi bounds unfinished input here instead of racing the adapter's own cleanup.
    autoCleanupIncoming: false,
    async fetch(request, env) {
      try {
        return await fetch(request, env);
      } finally {
        if (env.incoming instanceof IncomingMessage && env.outgoing instanceof ServerResponse)
          finish(request, env.incoming, env.outgoing);
      }
    },
  });
}

/** Listens on the configured host and port; resolves once it does. */
function listen(novi: NoviApp, config: Config): Promise<ServerType> {
  const server = createHttpServer(novi.app.fetch);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

/**
 * What whoever runs Novi reads of the settings it does not know, or null
 * where there are none. One not written as a setting is counted, not named:
 * its name may hold what was meant as a value.
 */
export function unknownWords({ names, unnamed }: UnknownSettings): string | null {
  const count = names.length + unnamed;
  if (count === 0) return null;
  const listed = [
    ...names,
    ...(unnamed > 0
      ? [
          `${unnamed}${names.length > 0 ? " more" : ""} whose name${unnamed === 1 ? " is" : "s are"} not written as a setting's (capitals, digits, and underscores) and may hold a value, so ${unnamed === 1 ? "it is" : "they are"} not shown`,
        ]
      : []),
  ];
  return `Novi ${RELEASE} does not know ${count === 1 ? "this setting, so it does" : "these settings, so they do"} nothing: ${listed.join(", ")}. Check the spelling against the settings in the guide to running Novi.`;
}

/**
 * What every start says first: which Novi it is, whatever the log level, so
 * that whatever goes wrong after it, the log says that; then, as a warning
 * at the level asked for, the settings it does not know, a mistyped name
 * being often why one that is needed seems to be missing.
 */
function sayStart(logger: Logger, mode?: Config["mode"]): void {
  createLogger({ level: "info" }).info(`Novi ${RELEASE} is starting.`, {
    release: RELEASE,
    ...(mode === undefined ? {} : { mode }),
  });
  const unknown = unknownSettings(process.env);
  const words = unknownWords(unknown);
  if (words !== null) logger.warn(words, { settings: unknown.names });
}

async function runServer(config: Config, logger: Logger, options: StartOptions): Promise<void> {
  sayStart(logger, config.mode);
  const registries = registriesOf(options, config);
  const { visualizations } = options;
  if (visualizations !== undefined) {
    // The drawing thread loads it for the first report: what is wrong with it is said now.
    await startStep(
      {
        doing: `loading the visualizations of ${visualizations.href}`,
        cause: ownWords,
        left: "Nothing was changed.",
      },
      () => loadVisualizations(visualizations),
    );
  }
  const runtime = await openRuntime(config, logger);
  logger.info(runtime.description, { mode: config.mode });
  if (config.baseMapLoopbackHttp.length > 0) {
    logger.warn(
      "NOVI_BASE_MAP_LOOPBACK_HTTP lets viewers request map tiles over plain HTTP from their own machine. Leave it unset except when trying a stand-in.",
      { places: config.baseMapLoopbackHttp.map((place) => `${place.host}:${place.port}`) },
    );
  }
  if (config.syncLoopbackHttp.length > 0) {
    // Said at every start: it opens ports of this machine to requests an administrator's address sends.
    logger.warn(
      "NOVI_SYNC_LOOPBACK_HTTP opens places on this machine to synced sources' services, over plain http. It is for trying Novi against a stand-in; leave it unset otherwise.",
      { places: config.syncLoopbackHttp.map((place) => `${place.host}:${place.port}`) },
    );
  }
  if (config.syncServerCredentials) {
    // Said at every start: whoever may add a data source reads what the server's own role can.
    logger.warn(
      "NOVI_SYNC_SERVER_CREDENTIALS lets synced sources sign in as this server: anyone who may add a data source can read whatever the server's cloud role or environment's credentials can, and the AWS SDK finds those credentials its own way, outside Novi's host rules.",
    );
  }
  /** Where it listens, as its log may say it. */
  const address = mayHoldSecret(config.host)
    ? `the address NOVI_HOST gives (not shown here, as it may hold a secret) and port ${config.port}`
    : `${config.host}:${config.port}`;
  let signals: Signals | null = null;
  let begun: NoviApp | null = null;
  let novi: NoviApp;
  let server: ServerType;
  try {
    // Before any job or request: a database this release does not match is never written to.
    await prepareDatabase(runtime);
    // A folder of copies another installation uses is never written to or tidied.
    await startStep(
      {
        doing: `checking the folder synced data sources keep their copies in (${config.syncDir})`,
        cause: (error) => (isNoviError(error) ? error.message : fileFailure(error)),
        left: "Nothing in it was changed.",
      },
      () => claimSyncFolder(runtime.database.db, config.syncDir),
    );
    const { syncWorkDir } = config;
    if (syncWorkDir !== null) {
      await startStep(
        {
          doing: `opening the folder syncs write their next copies in (${syncWorkDir}, NOVI_SYNC_WORK_DIR)`,
          cause: fileFailure,
          left: "Nothing in it was changed.",
        },
        async () => {
          await mkdir(syncWorkDir, { recursive: true, mode: 0o700 });
          await access(syncWorkDir, constants.R_OK | constants.W_OK);
        },
      );
    }
    signals = runtime.database.signals(logger);
    const heapBytes = heapForResults(config.mode);
    novi = createApp({
      config,
      db: runtime.database.db,
      ready: runtime.database.ready,
      ...registries,
      connectContext: connectContextOf(config),
      logger,
      secrets: createSecretBox(runtime.secretKeys),
      webDist: options.webDist ? fileURLToPath(options.webDist) : DEFAULT_WEB_DIST,
      signals,
      heapBytes,
      // Servers on one PostgreSQL database share query work; one in embedded mode is alone.
      cluster:
        runtime.database.mode === "postgres" ? { heartbeat: runtime.database.heartbeat } : null,
    });
    begun = novi;
    const app = novi;
    sayMemory(logger, config, app.services.pipeline.limits);
    const nothingServed = "Novi stopped before serving anything or running any background work.";
    await startStep(
      {
        doing: `starting its services on ${runtime.where}`,
        cause: databaseFailure,
        left: nothingServed,
      },
      () => app.start(),
    );
    // Said at every start while it is so: until someone needs a password, nothing else shows it.
    const unreadable = await startStep(
      {
        doing: `checking the stored secrets in ${runtime.where}`,
        cause: databaseFailure,
        left: nothingServed,
      },
      () => unreadableSecrets(app.services),
    );
    if (unreadable !== null) logger.warn(unreadable);
    try {
      await ensureSampleDatasource(app.services);
    } catch (error) {
      // The sample is a welcome, not a need: a server that cannot add it still serves.
      logger.warn("Novi could not add the sample data source.", { error });
    }
    const setupUrl = await startStep(
      {
        doing: `making the setup link in ${runtime.where}`,
        cause: databaseFailure,
        left: nothingServed,
      },
      () => ensureSetupLink(app.services),
    );
    if (setupUrl) {
      // A warning, so that it is still printed when the log level hides ordinary lines:
      // the link is the only way into a new installation.
      logger.warn(
        "Novi is not set up yet. Open the setup link to create the first administrator; it works once.",
        { setupUrl },
      );
    }
    server = await startStep(
      {
        doing: `listening on ${address}`,
        cause: listenFailure,
        left: nothingServed,
      },
      () => listen(app, config),
    );
  } catch (error) {
    // What was begun is given up, so the process ends holding nothing (the data directory's lock).
    await begun?.close().catch(() => {});
    await signals?.close().catch(() => {});
    await runtime.close().catch(() => {});
    throw error;
  }
  logger.info(`Novi is listening on ${address}; people open ${config.site.origin}.`);
  novi.services.jobs.start(options.jobPollMs);

  let stopping = false;
  const stop = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    const began = performance.now();
    logger.info("Novi is stopping.", { signal, notReadyMs: config.stopNotReadyMs });
    setTimeout(() => {
      logger.error("Stopping took too long; Novi ends now.");
      end(signal);
    }, config.stopNotReadyMs + STOP_MS).unref();
    // 0. Not ready at once, and still serving for a while, so a load balancer sends people
    // to the other servers before this one refuses them.
    novi.unready();
    if (config.stopNotReadyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.stopNotReadyMs));
    }
    // 1. Runs and downloads are cancelled, so their streams end; new ones are refused.
    novi.cancel();
    // 2. No new connections; open ones close as their streams end, idle ones at once.
    await reportingStop(logger, async (step) => {
      step("HTTP listener");
      await closeListener(server, CLOSE_LISTENER_MS);
      // 3. What it holds for the other servers: its claims, its places once its statements
      // have ended, and its row.
      await novi.close(step);
      step("PostgreSQL notification listener");
      await signals?.close();
      await runtime.close(step);
    });
    logger.info("Novi stopped.", { durationMs: Math.round(performance.now() - began) });
    if (novi.services.pipeline.stops.open > 0) {
      logger.warn(
        "A statement Novi stopped had not ended in its data source's engine; Novi ends without waiting for it.",
        { statements: novi.services.pipeline.stops.open },
      );
      end(signal);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

/**
 * The longest stopping takes once the server stops serving (after
 * `stopNotReadyMs` from the signal): past it the process ends whatever is left.
 */
export const STOP_MS = 8_000;
/** How long open connections have to end once their runs are cancelled, before they are closed. */
const CLOSE_LISTENER_MS = 2_000;

/**
 * Stops accepting connections, closes each one as soon as it is idle (its
 * stream ended), and closes those still open after `waitMs`.
 */
async function closeListener(server: ServerType, waitMs: number): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  const closeIdle = () => {
    if ("closeIdleConnections" in server) server.closeIdleConnections();
  };
  closeIdle();
  const idle = setInterval(closeIdle, 20);
  const late = await Promise.race([
    closed.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), waitMs).unref()),
  ]);
  clearInterval(idle);
  if (late && "closeAllConnections" in server) {
    server.closeAllConnections();
    await closed;
  }
}

/** Preserve the stopping signal for the supervisor, even with native work in flight. */
function end(signal: NodeJS.Signals): never {
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  // The signal is delivered at once; this is not reached.
  process.exit(1);
}

async function runMigrations(config: Config, logger: Logger): Promise<void> {
  const runtime = await openRuntime(config, logger);
  try {
    await prepareDatabase(runtime);
    logger.info("Migrations are applied.", { release: RELEASE, mode: config.mode });
  } finally {
    await runtime.close();
  }
}

async function printRecoveryLink(
  config: Config,
  logger: Logger,
  options: StartOptions,
  email: string | undefined,
) {
  if (!email) throw new Error("Give the person's email: recovery-link <email>.");
  const registries = registriesOf(options, config);
  const runtime = await openRuntime(config, logger);
  try {
    await prepareDatabase(runtime);
    const novi = createApp({
      config,
      db: runtime.database.db,
      ready: runtime.database.ready,
      ...registries,
      connectContext: connectContextOf(config),
      logger,
      secrets: createSecretBox(runtime.secretKeys),
    });
    const link = await recoveryLink(novi.services, email);
    process.stdout.write(
      `Open this link within an hour to choose a new password for ${email}:\n${link.url}\n`,
    );
    if (link.madeAdministrator) {
      process.stdout.write(
        `No active administrator could sign in, so ${email} is now an administrator.\n`,
      );
    }
  } finally {
    await runtime.close();
  }
}

const MB = 1024 * 1024;

/** What a server takes of its container's memory beside its heap and an answer's garbage, in MB. */
const BESIDE_HEAP_MB = { postgres: 100, embedded: 128 } as const;

/**
 * The heap this process may fill, in bytes: V8's own limit, or what the
 * container (or machine) leaves for it where that is less, since V8 takes no
 * less than 256 MB for its own however small the container is. V8's limit
 * counts its space for new objects too, 3/128 of the rest in a container and
 * 48 MB at most.
 */
export function heapForResults(
  mode: Config["mode"],
  limit = getHeapStatistics().heap_size_limit,
  memory = memoryLimit(),
): number {
  const own = limit - Math.min(48 * MB, (limit * 3) / 131);
  return Math.min(own, memory - BESIDE_HEAP_MB[mode] * MB);
}

/** Says which of its limits on results this server's memory makes less than Novi's defaults. */
function sayMemory(logger: Logger, config: Config, limits: RunLimits): void {
  const usual = resolveRunLimits(config.queries);
  const less: Record<string, number> = {};
  if (limits.heldResultBytes < usual.heldResultBytes)
    less.heldResultsMb = limits.heldResultBytes / MB;
  if (limits.cacheBytes < usual.cacheBytes) less.cacheMb = limits.cacheBytes / MB;
  if (limits.maxResultBytes < usual.maxResultBytes)
    less.largestAnswerMb = limits.maxResultBytes / MB;
  if (Object.keys(less).length === 0) return;
  logger.info(
    "This server has less memory than Novi's defaults need, so it takes less for results. Give the container more memory, or Node a larger heap, to raise this.",
    less,
  );
}

/** Runs the command in `process.argv` (serving by default) with what `options` offers. */
export async function startNovi(options: StartOptions): Promise<void> {
  const [command = "serve", ...args] = process.argv.slice(2);
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    const logger = createLogger({ level: askedLogLevel(process.env) });
    sayStart(logger);
    if (error instanceof ConfigError) logger.error(error.message);
    else logger.error("Novi could not start.", { error });
    process.exit(1);
  }
  const logger = createLogger({
    level: config.logLevel,
    hide: (text) => hideFolders(config.hiddenFolders, text),
  });
  try {
    if (command === "serve") await runServer(config, logger, options);
    else if (command === "migrate") await runMigrations(config, logger);
    else if (command === "recovery-link") {
      await printRecoveryLink(config, logger, options, args[0]);
    } else {
      process.stderr.write(
        `Unknown command "${command}". Commands: serve (the default), migrate, recovery-link <email>.\n`,
      );
      process.exit(2);
    }
  } catch (error) {
    if (saysEnough(error) || error instanceof NoviError) logger.error(error.message);
    else logger.error("Novi could not start.", { error });
    process.exit(1);
  }
}
