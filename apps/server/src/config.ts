import { BlockList, isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { type LoopbackPlace, LoopbackPlaceError, parseLoopbackPlaces } from "@novi/connectors";
import { COMBINED_VALUES_CEILING } from "@novi/core";
import { z } from "zod";
import { DEFAULT_RUN_LIMITS } from "./pipeline/limits.ts";

/**
 * The server's configuration, read once from environment variables at
 * startup. Settings an administrator may change while the server runs live
 * in the application database instead (see `settings`).
 */

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  /**
   * `embedded`: PGlite in the data directory, one process. `postgres`: the
   * database at `NOVI_DATABASE_URL`, any number of processes.
   */
  mode: "embedded" | "postgres";
  /**
   * How long a stopping server answers not ready, still serving, before it
   * stops, in milliseconds: a load balancer's time to send people elsewhere.
   */
  stopNotReadyMs: number;
  port: number;
  host: string;
  /** The public origin: the one source of it for cookies, links, and the cross-site check. */
  site: {
    /** `https://bi.example.com`, without a trailing slash. */
    origin: string;
    /** Whether cookies are marked `Secure`. */
    secure: boolean;
  };
  /**
   * Absolute; a relative one is read from the folder the server starts in.
   * Holds the embedded database, its lock, and its secret key.
   */
  dataDir: string;
  /** Folders given above and below whose paths the log must not repeat (`hideFolders`). */
  hiddenFolders: HiddenFolder[];
  databaseUrl: string | null;
  /**
   * Keys from `NOVI_SECRET_KEY`, 32 bytes each; the first encrypts and all
   * decrypt. Empty in embedded mode without the variable: the key file in
   * the data directory is used.
   */
  secretKeys: Buffer[];
  /**
   * Absolute. A folder inside the data directory that file-based data
   * sources may always open: the sample database lives there, and files put
   * there need no further configuration.
   */
  filesDir: string;
  /** Other directories file-based data sources may open (absolute), from `NOVI_FILE_ROOTS`. */
  fileRoots: string[];
  /**
   * Absolute. Where synced data sources keep their copies (`NOVI_SYNC_DIR`):
   * a folder per source. Servers sharing one database must share this
   * folder (a network file system), or each refuses the copies it cannot
   * see. The data directory's `synced` folder when not set.
   */
  syncDir: string;
  /**
   * Absolute. A folder on this server's own disk its syncs write their
   * working copies in (`NOVI_SYNC_WORK_DIR`), where `syncDir` is a network
   * file system: DuckDB advises against writing a database over one. Null
   * when not set: they are written in `syncDir`.
   */
  syncWorkDir: string | null;
  uploads: { fileBytes: number; totalBytes: number; columns: number };
  /**
   * The loopback addresses and ports a synced source's service may be at,
   * reached there over plain `http` too (`NOVI_SYNC_LOOPBACK_HTTP`), for
   * trying one against a stand-in on this machine. Empty when not set.
   * Every other service is reached over `https`, at an address the host
   * rules allow.
   */
  syncLoopbackHttp: LoopbackPlace[];
  /** The only places a viewer's browser may ask for tiles over plain HTTP, for a local trial. */
  baseMapLoopbackHttp: LoopbackPlace[];
  /**
   * Whether a synced source may sign in as the server itself
   * (`NOVI_SYNC_SERVER_CREDENTIALS`): with the cloud role the server runs
   * under, or the credentials its environment holds. Anyone who may add a
   * data source can then read whatever those can. Off unless set.
   */
  syncServerCredentials: boolean;
  /**
   * The only hosts and networks data sources may connect to. Empty means any
   * host, except the addresses drivers never connect to (cloud metadata
   * services, link-local ranges).
   */
  allowedHosts: string[];
  /** Addresses and networks of proxies whose forwarding headers are believed. */
  trustedProxies: string[];
  /**
   * Addresses and small networks of proxies that sign people in, whose word
   * for who a request is from is believed (`NOVI_SIGN_IN_PROXIES`). Apart
   * from `trustedProxies`, whose word is taken for a client's address and
   * nothing more: a load balancer there passes on whatever a visitor sends.
   */
  signInProxies: string[];
  /**
   * Whether a sign-in provider may be reached over plain `http` at a
   * loopback address (`NOVI_SIGN_IN_LOOPBACK_HTTP`), for trying one on this
   * machine. Every other provider is reached over `https`.
   */
  signInLoopbackHttp: boolean;
  sessions: {
    /** A session ends after this long without a request, in milliseconds. */
    idleMs: number;
    /** A session ends this long after sign-in whatever happens, in milliseconds. */
    absoluteMs: number;
  };
  logLevel: LogLevel;
  /** Limits of query runs the operator sets. */
  queries: {
    /** How long one run may take at its data source, in milliseconds. */
    timeoutMs: number;
    /** Bytes a result may hold as sent (each value's JSON in UTF-8) before it is cut; by the heap when not set. */
    maxResultBytes?: number;
    /** Bytes of results the cache may hold in each server's memory; 0 turns caching off; by the heap when not set. */
    cacheBytes?: number;
    /** Bytes of results kept in the application database for every server (PostgreSQL mode), as stored. */
    sharedCacheBytes: number;
    /** Bytes of results the server holds at once; four results at the limit, or fewer by the heap, when not set. */
    heldResultBytes?: number;
    /** How long listing a filter's values may take, in milliseconds. */
    valuesTimeoutMs: number;
    /** The most rows a download writes. */
    downloadMaxRows: number;
    /** How long a download may take, in milliseconds. */
    downloadTimeoutMs: number;
    /** The most rows one window of a table's reading jumps past its place (`RunLimits.maxSkipRows`). */
    maxSkipRows: number;
    /** The values all inputs of one question over several data sources may hand to the combining step. */
    combineValues: number;
    /** Combining steps the server runs at once. */
    combineAtOnce: number;
    /** The memory one combining step may use, in bytes. */
    combineMemoryBytes: number;
  };
}

/** Every problem with the environment, each naming its variable. */
export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(
      `Novi cannot start because of its configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Splits a list variable on commas, dropping blanks. */
function list(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/** Whether text is an IP address or a network in CIDR notation. */
function isAddressOrNetwork(text: string): boolean {
  const [address, prefix, ...rest] = text.split("/");
  if (address === undefined || rest.length > 0) return false;
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** The IPv6 addresses that stand for IPv4 ones: `::ffff:10.0.0.7`. */
const MAPPED = new BlockList();
MAPPED.addSubnet("::ffff:0:0", 96, "ipv6");

/**
 * Whether an address or network, as `isAddressOrNetwork` takes them, is
 * one network of machines at most: a /24 of IPv4, a /64 of IPv6.
 */
function isOneNetworkAtMost(text: string): boolean {
  const [address = "", prefix] = text.split("/");
  if (prefix === undefined) return true;
  if (isIP(address) === 4) return Number(prefix) >= 24;
  return Number(prefix) >= (MAPPED.check(address, "ipv6") ? 96 + 24 : 64);
}

/**
 * Decodes a secret key: base64 or base64url text of exactly 32 bytes, as
 * `openssl rand -base64 32` writes it. Returns null for anything else.
 */
export function decodeSecretKey(text: string): Buffer | null {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
  const key = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return key.length === 32 ? key : null;
}

const intIn = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/**
 * Whether what a setting was given may hold a secret put in the wrong
 * place: a URL or a connection string with a password in it (`@`, `=`), a
 * key or a token (32 characters or more with no dot between them). The one
 * judge of it: whatever a start says of a setting's value asks this first.
 * It decides what is said, never what is accepted.
 * `part` is one entry of a list, and `whole` all the setting holds: a
 * password with a comma in it is several entries, each harmless alone.
 */
export const mayHoldSecret = (part: string, whole: string = part): boolean =>
  /[@=]/.test(whole) || part.split(".").some((piece) => piece.length >= 32);

/** What a refused setting was given, for whoever runs Novi, unless it may hold a secret. */
const given = (part: string, whole: string = part): string =>
  mayHoldSecret(part, whole) ? "a value not shown here (it may hold a secret)" : `"${part}"`;

/** A folder a setting gives that may hold a secret, at the path it is read as. */
export interface HiddenFolder {
  setting: string;
  path: string;
}

/**
 * `text` with each of `folders` called by its setting, in every path made
 * from it. A folder is used whatever it is called; what is hidden is only
 * what the server says of it.
 */
export function hideFolders(folders: readonly HiddenFolder[], text: string): string {
  return folders.reduce(
    (said, { setting, path }) =>
      said.replaceAll(path, `(the folder ${setting} gives, not shown as it may hold a secret)`),
    text,
  );
}

/** Text that can be a host's name: labels of letters, digits, hyphens, and underscores. */
const HOST_NAME = /^[A-Za-z0-9_-]{1,63}(\.[A-Za-z0-9_-]{1,63})*\.?$/;

/** The log level `env` asks for, whatever else in it is wrong; `info` where it asks for none there is. */
export function askedLogLevel(env: Record<string, string | undefined>): LogLevel {
  const asked = env.NOVI_LOG_LEVEL?.trim();
  return LOG_LEVELS.find((level) => level === asked) ?? "info";
}

/**
 * Reads the configuration from `env`. Throws a `ConfigError` listing every
 * variable that is wrong and what it should be. What a variable holds comes
 * into a problem through `given` alone, and no other error's words do.
 */
export function loadConfig(env: Record<string, string | undefined>, cwd = process.cwd()): Config {
  const problems: string[] = [];
  const read = <T, F extends T | undefined>(
    name: string,
    schema: z.ZodType<T>,
    fallback: F,
    hint: string,
  ): T | F => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = schema.safeParse(raw.trim());
    if (parsed.success) return parsed.data;
    problems.push(`${name} is ${given(raw)}; ${hint}`);
    return fallback;
  };

  const port = read("NOVI_PORT", intIn(1, 65535), 3000, "it must be a port number, 1 to 65535.");
  const host = read(
    "NOVI_HOST",
    z
      .string()
      .max(255)
      .refine((text) => isIP(text) !== 0 || HOST_NAME.test(text)),
    "localhost",
    "it must be a host name or address to listen on.",
  );

  let site = { origin: `http://localhost:${port}`, secure: false };
  const siteText = env.NOVI_SITE_URL?.trim();
  if (siteText) {
    let url: URL | undefined;
    try {
      url = new URL(siteText);
    } catch {
      problems.push(
        `NOVI_SITE_URL is ${given(siteText)}; it must be the address people open, such as https://bi.example.com.`,
      );
    }
    if (url) {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        problems.push(
          `NOVI_SITE_URL is ${given(siteText)}; it must start with https:// or http://.`,
        );
      } else if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
        problems.push(
          `NOVI_SITE_URL is ${given(siteText)}; Novi must be served at the root of its host, so give only the origin (such as https://bi.example.com).`,
        );
      } else if (url.username !== "" || url.password !== "") {
        problems.push(`NOVI_SITE_URL must not contain a user name or password.`);
      } else {
        site = { origin: url.origin, secure: url.protocol === "https:" };
      }
    }
  }

  const hiddenFolders: HiddenFolder[] = [];
  /** The folder `text` gives, taken whatever it holds: what may be a secret is only not said. */
  const folder = (setting: string, text: string | undefined, whole = text): string | null => {
    const asked = text?.trim();
    if (!asked) return null;
    const path = resolve(cwd, asked);
    // The root's own path is in every other.
    if (path !== resolve("/") && mayHoldSecret(asked, isAbsolute(asked) ? asked : whole))
      hiddenFolders.push({ setting, path });
    return path;
  };

  const dataDir = folder("NOVI_DATA_DIR", env.NOVI_DATA_DIR) ?? resolve(cwd, ".novi");

  let databaseUrl: string | null = null;
  const databaseText = env.NOVI_DATABASE_URL?.trim();
  if (databaseText) {
    try {
      const url = new URL(databaseText);
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error();
      databaseUrl = databaseText;
    } catch {
      problems.push(
        "NOVI_DATABASE_URL must be a PostgreSQL connection URL such as postgres://novi:password@db.internal:5432/novi.",
      );
    }
  }
  const mode = databaseText ? "postgres" : "embedded";

  const secretKeys: Buffer[] = [];
  const keyText = env.NOVI_SECRET_KEY?.trim();
  if (keyText) {
    for (const [index, item] of list(keyText).entries()) {
      const key = decodeSecretKey(item);
      if (key) secretKeys.push(key);
      else
        problems.push(
          `NOVI_SECRET_KEY: key ${index + 1} is not 32 bytes in base64. Make one with \`openssl rand -base64 32\`.`,
        );
    }
  } else if (mode === "postgres") {
    problems.push(
      "NOVI_SECRET_KEY is required with NOVI_DATABASE_URL: it encrypts data source passwords and other secrets. Make one with `openssl rand -base64 32` and keep it safe; without it those secrets cannot be read.",
    );
  }

  const fileRoots = list(env.NOVI_FILE_ROOTS).flatMap(
    (root) => folder("NOVI_FILE_ROOTS", root, env.NOVI_FILE_ROOTS) ?? [],
  );
  const allowedHosts = list(env.NOVI_ALLOWED_HOSTS);
  for (const item of allowedHosts) {
    if (!isAddressOrNetwork(item) && !/^[A-Za-z0-9.*-]+(:\d+)?$/.test(item)) {
      problems.push(
        `NOVI_ALLOWED_HOSTS: ${given(item, env.NOVI_ALLOWED_HOSTS)} is not a host name, an address, or a network such as 10.0.0.0/8.`,
      );
    }
  }
  const trustedProxies = list(env.NOVI_TRUSTED_PROXIES);
  for (const item of trustedProxies) {
    if (!isAddressOrNetwork(item)) {
      problems.push(
        `NOVI_TRUSTED_PROXIES: ${given(item, env.NOVI_TRUSTED_PROXIES)} is not an address or a network such as 10.0.0.0/8.`,
      );
    }
  }

  const signInProxies = list(env.NOVI_SIGN_IN_PROXIES);
  for (const item of signInProxies) {
    if (!isAddressOrNetwork(item)) {
      problems.push(
        `NOVI_SIGN_IN_PROXIES: ${given(item, env.NOVI_SIGN_IN_PROXIES)} is not an address, such as 10.0.0.7, or a network, such as 10.0.0.0/28.`,
      );
    } else if (!isOneNetworkAtMost(item)) {
      problems.push(
        `NOVI_SIGN_IN_PROXIES: ${given(item, env.NOVI_SIGN_IN_PROXIES)} is too many machines: each could sign in as anyone. List the proxy's own addresses, or a network of its own no wider than a /24 (a /64 for IPv6).`,
      );
    }
  }

  const signInLoopbackHttp = read(
    "NOVI_SIGN_IN_LOOPBACK_HTTP",
    z.enum(["true", "false"]),
    "false",
    "it must be true or false.",
  );
  function loopbackPlaces(key: string): LoopbackPlace[] {
    try {
      return parseLoopbackPlaces(env[key] ?? "");
    } catch (error) {
      const refused =
        error instanceof LoopbackPlaceError
          ? `${given(error.entry, env[key])} ${error.why}`
          : "it cannot be read.";
      problems.push(
        `${key}: ${refused} It names each place on this machine it opens, separated by commas.`,
      );
    }
    return [];
  }
  const MB = 1024 * 1024;
  const uploads = {
    fileBytes: read("NOVI_UPLOAD_FILE_MB", intIn(1, 10240), 200, "use 1 to 10240 MB.") * MB,
    totalBytes: read("NOVI_UPLOAD_TOTAL_GB", intIn(1, 65536), 10, "use 1 to 65536 GB.") * 1024 * MB,
    columns: read("NOVI_UPLOAD_COLUMNS", intIn(1, 2000), 2000, "use 1 to 2000 columns."),
  };
  const syncLoopbackHttp = loopbackPlaces("NOVI_SYNC_LOOPBACK_HTTP");
  const baseMapLoopbackHttp = loopbackPlaces("NOVI_BASE_MAP_LOOPBACK_HTTP");
  const syncDir = folder("NOVI_SYNC_DIR", env.NOVI_SYNC_DIR) ?? join(dataDir, "synced");
  const syncWork = folder("NOVI_SYNC_WORK_DIR", env.NOVI_SYNC_WORK_DIR);
  // The sync folder itself is what it is when not set.
  const syncWorkDir = syncWork === syncDir ? null : syncWork;
  const syncServerCredentials = read(
    "NOVI_SYNC_SERVER_CREDENTIALS",
    z.enum(["true", "false"]),
    "false",
    "it must be true or false.",
  );

  const idleDays = read(
    "NOVI_SESSION_IDLE_DAYS",
    z.coerce.number().min(0.01).max(365),
    7,
    "it must be a number of days, up to 365.",
  );
  const absoluteDays = read(
    "NOVI_SESSION_MAX_DAYS",
    z.coerce.number().min(0.01).max(365),
    30,
    "it must be a number of days, up to 365.",
  );
  if (absoluteDays < idleDays) {
    problems.push(
      "NOVI_SESSION_MAX_DAYS must be at least NOVI_SESSION_IDLE_DAYS: a session cannot idle longer than it may last.",
    );
  }

  const logLevel = read(
    "NOVI_LOG_LEVEL",
    z.enum(LOG_LEVELS),
    "info",
    `it must be one of ${LOG_LEVELS.join(", ")}.`,
  );

  const queryTimeoutSeconds = read(
    "NOVI_QUERY_TIMEOUT_SECONDS",
    z.coerce
      .number()
      .min(1)
      .max(24 * 60 * 60),
    DEFAULT_RUN_LIMITS.timeoutMs / 1000,
    "it must be a number of seconds, 1 to 86400.",
  );
  const maxResultMb = read(
    "NOVI_QUERY_MAX_RESULT_MB",
    z.coerce.number().min(1).max(4096),
    undefined,
    "it must be a number of megabytes, 1 to 4096.",
  );
  const cacheMb = read(
    "NOVI_QUERY_CACHE_MB",
    z.coerce.number().min(0).max(65_536),
    undefined,
    "it must be a number of megabytes, 0 (no cache) to 65536.",
  );
  const sharedCacheMb = read(
    "NOVI_QUERY_SHARED_CACHE_MB",
    z.coerce.number().min(1).max(1_048_576),
    DEFAULT_RUN_LIMITS.sharedCacheBytes / MB,
    "it must be a number of megabytes, 1 or more.",
  );

  const valuesTimeoutSeconds = read(
    "NOVI_VALUES_TIMEOUT_SECONDS",
    z.coerce.number().min(1).max(600),
    DEFAULT_RUN_LIMITS.valuesTimeoutMs / 1000,
    "it must be a number of seconds, 1 to 600.",
  );
  const downloadMaxRows = read(
    "NOVI_DOWNLOAD_MAX_ROWS",
    z.coerce.number().int().min(1).max(100_000_000),
    DEFAULT_RUN_LIMITS.downloadMaxRows,
    "it must be a whole number of rows, 1 to 100000000.",
  );
  const downloadTimeoutSeconds = read(
    "NOVI_DOWNLOAD_TIMEOUT_SECONDS",
    z.coerce.number().min(1).max(86_400),
    DEFAULT_RUN_LIMITS.downloadTimeoutMs / 1000,
    "it must be a number of seconds, 1 to 86400.",
  );
  const maxSkipRows = read(
    "NOVI_TABLE_MAX_SKIP_ROWS",
    z.coerce.number().int().min(1).max(10_000_000),
    DEFAULT_RUN_LIMITS.maxSkipRows,
    "it must be a whole number of rows, 1 to 10000000.",
  );
  const combineValues = read(
    "NOVI_COMBINE_MAX_VALUES",
    z.coerce.number().int().min(1).max(COMBINED_VALUES_CEILING),
    DEFAULT_RUN_LIMITS.combineValues,
    `it must be a whole number of values, 1 to ${COMBINED_VALUES_CEILING}.`,
  );
  const combineAtOnce = read(
    "NOVI_COMBINE_AT_ONCE",
    z.coerce.number().int().min(1).max(64),
    DEFAULT_RUN_LIMITS.combineAtOnce,
    "it must be a whole number of steps, 1 to 64.",
  );
  const combineMemoryMb = read(
    "NOVI_COMBINE_MEMORY_MB",
    z.coerce.number().int().min(16).max(65_536),
    DEFAULT_RUN_LIMITS.combineMemoryBytes / MB,
    "it must be a whole number of megabytes, 16 to 65536.",
  );
  const heldMb = read(
    "NOVI_QUERY_HELD_RESULTS_MB",
    z.coerce.number().min(1).max(1_048_576),
    undefined,
    "it must be a number of megabytes, 1 or more.",
  );

  // Embedded mode is one server: there is nowhere else to send people.
  const stopNotReadySeconds = read(
    "NOVI_STOP_NOT_READY_SECONDS",
    z.coerce.number().min(0).max(300),
    mode === "postgres" ? 2 : 0,
    "it must be a number of seconds, 0 to 300.",
  );

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    mode,
    stopNotReadyMs: Math.round(stopNotReadySeconds * 1000),
    port,
    host,
    site,
    dataDir,
    // The longest first, so one inside another is called by its own setting.
    hiddenFolders: hiddenFolders.sort((a, b) => b.path.length - a.path.length),
    databaseUrl,
    secretKeys,
    filesDir: join(dataDir, "files"),
    fileRoots,
    syncDir,
    syncWorkDir,
    uploads,
    syncLoopbackHttp,
    baseMapLoopbackHttp,
    syncServerCredentials: syncServerCredentials === "true",
    allowedHosts,
    trustedProxies,
    signInProxies,
    signInLoopbackHttp: signInLoopbackHttp === "true",
    sessions: { idleMs: idleDays * DAY_MS, absoluteMs: absoluteDays * DAY_MS },
    logLevel,
    queries: {
      timeoutMs: Math.round(queryTimeoutSeconds * 1000),
      ...(maxResultMb === undefined ? {} : { maxResultBytes: Math.round(maxResultMb * MB) }),
      ...(cacheMb === undefined ? {} : { cacheBytes: Math.round(cacheMb * MB) }),
      sharedCacheBytes: Math.round(sharedCacheMb * MB),
      ...(heldMb === undefined ? {} : { heldResultBytes: Math.round(heldMb * MB) }),
      valuesTimeoutMs: Math.round(valuesTimeoutSeconds * 1000),
      downloadMaxRows,
      downloadTimeoutMs: Math.round(downloadTimeoutSeconds * 1000),
      maxSkipRows,
      combineValues,
      combineAtOnce,
      combineMemoryBytes: combineMemoryMb * MB,
    },
  };
}

/** What the name of every setting of Novi's begins with. */
const SETTING_PREFIX = "NOVI_";

/**
 * The name of every setting there is: whatever `loadConfig` asks its
 * environment for, so a setting it reads is known by being read. It must
 * ask for each whatever the others hold.
 */
export function settingNames(): string[] {
  const asked = new Set<string>();
  loadConfig(
    new Proxy<Record<string, string | undefined>>(
      {},
      {
        get(_, name) {
          asked.add(String(name));
          return undefined;
        },
      },
    ),
    "/",
  );
  return [...asked];
}

/**
 * How a setting's name is written, and no longer than one gets. A line of
 * a settings file read as a name (`NOVI_DATABASE_URL: postgres://...`) or a
 * name with a key pasted onto it is not written so.
 */
const WRITTEN_AS_SETTING = /^NOVI_[A-Z][A-Z0-9_]{0,34}$/;

export interface UnknownSettings {
  /** Names written as a setting's is, in order: these may be shown. */
  names: string[];
  /** How many others there are. What they are called may hold a value, so it is never shown. */
  unnamed: number;
}

/**
 * The variables in `env` that begin as a setting of Novi's does and are
 * none (a mistyped one, or one of another release): what they say is not
 * done, so whoever runs Novi is told of them, never of what they hold. A
 * blank one counts as not set, as it does for a setting.
 */
export function unknownSettings(env: Record<string, string | undefined>): UnknownSettings {
  const known = new Set(settingNames());
  const unknown = Object.keys(env).filter(
    (name) => name.startsWith(SETTING_PREFIX) && !known.has(name) && env[name]?.trim(),
  );
  const names = unknown.filter((name) => WRITTEN_AS_SETTING.test(name)).sort();
  return { names, unnamed: unknown.length - names.length };
}
