import { lookup as dnsLookup } from "node:dns/promises";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { type NativeSyntax, NoviError, type SessionNeeds } from "@novi/core";
import {
  type AddressBlock,
  formatAddress,
  inBlock,
  isPrivate,
  parseAddress,
  parseBlock,
  refusedReason,
  unwrapAddress,
} from "./addresses.ts";
import {
  liesIn,
  liesInPartOf,
  type Place,
  pathInside,
  placeOfFile,
  placeOfFolder,
} from "./folders.ts";
import type { ConnectContext } from "./types.ts";

/** Resolves a host name to its addresses, as `dns.promises.lookup` with `all: true` does. */
export type HostLookup = (host: string) => Promise<{ address: string; family: number }[]>;

/** The operator's limits on what data sources may reach, and the source's own zone. */
export interface ConnectContextOptions {
  /**
   * Hosts and networks sources may connect to (`NOVI_ALLOWED_HOSTS`): host
   * names (`db.internal`), domains (`.example.com` for the domain and its
   * subdomains, `*.example.com` for subdomains only), addresses, and CIDR
   * blocks (`10.0.0.0/8`, `fd00::/8`). Absent or empty, any host is allowed
   * except the addresses that are always refused.
   */
  allowedHosts?: readonly string[] | undefined;
  /**
   * Directories file sources may open files under (`NOVI_FILE_ROOTS`), as
   * their real paths spell them. None means no files. What is refused below
   * is refused by every path that reaches it (`folders.ts`).
   */
  fileRoots?: readonly string[] | undefined;
  /**
   * Directories never opened even under a root: Novi's own data directory.
   * A root that itself lies inside one of these is still honoured for the
   * files under it (the data directory's `files` folder).
   */
  deniedDirectories?: readonly string[] | undefined;
  /**
   * Directories never opened, whatever root names them or a folder inside
   * them: where Novi keeps copies of other data sources and people's
   * uploads, which a data source on a file there would read past their
   * access rules.
   */
  privateDirectories?: readonly string[] | undefined;
  /** The one folder that is opened though it lies inside one of those: the data directory's `files`. */
  ownFiles?: string | undefined;
  /** The data source's zone for dates and times stored without one. `UTC` when absent. */
  sourceTimeZone?: string | undefined;
  /** What the engine's dialect needs on every connection or statement. None when absent. */
  session?: SessionNeeds | undefined;
  /**
   * The syntax of each of the engine's languages, by the language's id, as
   * its dialect declares them (`ConnectContext.syntax`). None when absent:
   * then the driver refuses every statement it checks.
   */
  languages?: Readonly<Record<string, NativeSyntax>> | undefined;
  /** The data source's own folder for temporary files (`ConnectContext.workDirectory`). */
  workDirectory?: ConnectContext["workDirectory"];
  /** Name resolution, for tests. The system resolver when absent. */
  lookup?: HostLookup | undefined;
}

/**
 * Splits a list setting such as `NOVI_ALLOWED_HOSTS` or `NOVI_FILE_ROOTS`
 * into its entries: separated by commas, blanks trimmed, empty ones dropped.
 */
export function splitList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

type HostRule =
  | { kind: "name"; name: string }
  | { kind: "domain"; suffix: string; includeSelf: boolean }
  | { kind: "block"; block: AddressBlock };

function parseRule(entry: string): HostRule {
  const text = entry.trim().toLowerCase();
  const block = parseBlock(text);
  if (block !== null)
    return { kind: "block", block: { ...block, bytes: unwrapAddress(block.bytes) } };
  if (text.startsWith("*.")) return { kind: "domain", suffix: text.slice(1), includeSelf: false };
  if (text.startsWith(".")) return { kind: "domain", suffix: text, includeSelf: true };
  if (!/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/.test(text)) {
    throw new NoviError(
      "invalid-request",
      `NOVI_ALLOWED_HOSTS has an entry Novi cannot read: "${entry}". Use host names, .domains, addresses, or CIDR blocks such as 10.0.0.0/8.`,
    );
  }
  return { kind: "name", name: text.replace(/\.$/, "") };
}

function nameAllowed(name: string, rules: readonly HostRule[]): boolean {
  return rules.some((rule) => {
    if (rule.kind === "name") return rule.name === name;
    if (rule.kind === "domain") {
      return name.endsWith(rule.suffix) || (rule.includeSelf && name === rule.suffix.slice(1));
    }
    return false;
  });
}

function addressAllowed(address: Uint8Array, rules: readonly HostRule[]): boolean {
  return rules.some((rule) => rule.kind === "block" && inBlock(address, rule.block));
}

/**
 * The `ConnectContext` every driver uses: the operator's host and file rules,
 * implemented once. The server makes one per data source, with that source's
 * time zone.
 */
export function createConnectContext(options: ConnectContextOptions = {}): ConnectContext {
  const rules = (options.allowedHosts ?? []).filter((entry) => entry.trim() !== "").map(parseRule);
  const lookup: HostLookup =
    options.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const fileRoots = (options.fileRoots ?? []).filter((root) => root.trim() !== "");

  async function resolveHost(
    host: string,
    port: number,
    options: { privateAllowed?: boolean; alternatives?: boolean } = {},
  ): ReturnType<ConnectContext["resolveHost"]> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new NoviError(
        "datasource-unavailable",
        "The port must be a whole number from 1 to 65535. Check the port setting.",
      );
    }
    let name = host.trim().toLowerCase();
    if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
    name = name.replace(/\.$/, "");
    if (name === "") {
      throw new NoviError("datasource-unavailable", "Enter the host of the database server.");
    }
    const literal = parseAddress(name);
    let candidates: { address: string; bytes: Uint8Array }[];
    if (literal !== null) {
      candidates = [{ address: name, bytes: literal }];
    } else {
      let found: { address: string; family: number }[];
      try {
        found = await lookup(name);
      } catch {
        throw new NoviError(
          "datasource-unavailable",
          `Novi could not find the host "${host}". Check its spelling, and that Novi's server can look it up.`,
        );
      }
      candidates = found.flatMap((entry) => {
        const bytes = parseAddress(entry.address);
        return bytes === null ? [] : [{ address: entry.address, bytes }];
      });
      if (candidates.length === 0) {
        throw new NoviError(
          "datasource-unavailable",
          `The host "${host}" has no address Novi can connect to.`,
        );
      }
    }
    const allowedByName = rules.length === 0 || (literal === null && nameAllowed(name, rules));
    const approved: { address: string; family: 4 | 6 }[] = [];
    let firstRefusal: string | null = null;
    for (const candidate of candidates) {
      const plain = unwrapAddress(candidate.bytes);
      const reason = refusedReason(plain);
      // A refusal names the address only where it was given: what a name resolves to stays unsaid.
      if (reason !== null) {
        firstRefusal ??=
          literal === null
            ? `Novi does not connect to "${host}": it leads to ${reason}.`
            : `Novi does not connect to ${formatAddress(plain)}: it is ${reason}.`;
        continue;
      }
      if (!allowedByName && !addressAllowed(plain, rules)) {
        firstRefusal ??= `The host "${host}" is not one this server's operator allows data sources to reach. They can add it to NOVI_ALLOWED_HOSTS.`;
        continue;
      }
      // A service is reached on a private network only where the operator names it.
      const named = (literal === null && nameAllowed(name, rules)) || addressAllowed(plain, rules);
      if (options.privateAllowed === false && isPrivate(plain) && !named) {
        firstRefusal ??= `"${host}" is on a private network or this machine, which Novi reaches for a service only where this server's operator allows it. They can add it to NOVI_ALLOWED_HOSTS.`;
        continue;
      }
      approved.push({ address: formatAddress(plain), family: plain.length === 4 ? 4 : 6 });
      if (!options.alternatives) break;
    }
    const [first, ...alternatives] = approved;
    if (first) return alternatives.length ? { ...first, alternatives } : first;
    throw new NoviError("forbidden", firstRefusal ?? `Novi does not connect to "${host}".`);
  }

  async function resolveFile(path: string): Promise<string> {
    const given = path.trim();
    if (given === "") throw new NoviError("datasource-unavailable", "Enter the path of the file.");
    if (!isAbsolute(given)) {
      throw new NoviError(
        "datasource-unavailable",
        `Give the full path of the file, from the top folder (such as /data/sales.db), not "${given}".`,
      );
    }
    if (fileRoots.length === 0) {
      throw new NoviError(
        "forbidden",
        "This server opens no files: its operator has not listed any folders in NOVI_FILE_ROOTS.",
      );
    }
    let real: string;
    try {
      real = await realpath(given);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw new NoviError(
        "datasource-unavailable",
        code === "EACCES"
          ? `Novi's server is not allowed to read "${given}". Check the file's permissions.`
          : `Novi looked for "${given}" on the server that runs it, and there is no file there. The file must be on that server, or mounted into its container, in one of these folders: ${fileRoots.join(", ")}.`,
      );
    }
    /** Refused where what decides cannot be read: a folder the file is in, or one that is kept back. */
    const untold = () =>
      new NoviError(
        "forbidden",
        `Novi cannot tell whether "${given}" is in a folder data sources may not read, so it does not open it. Check that Novi's server may read the folders it is in.`,
      );
    let file: Place;
    let roots: Place[];
    try {
      file = await placeOfFile(real);
      // A root that cannot be read opens nothing by itself, and takes nothing from the others.
      roots = await Promise.all(
        fileRoots.map((root) =>
          placeOfFolder(root).catch(() => ({ path: resolve(root), folders: [] })),
        ),
      );
    } catch {
      throw untold();
    }
    if (!roots.some((root) => pathInside(real, root.path))) {
      throw new NoviError(
        "forbidden",
        `"${given}" is outside the folders this server may open files from: ${fileRoots.join(", ")}. Its operator lists more in NOVI_FILE_ROOTS.`,
      );
    }
    /** Whether the file is in one of `opened` that lies further inside `directory`. */
    const openedIn = (directory: Place, opened: readonly Place[]) =>
      opened.some(
        (each) => liesIn(each, directory) && !liesIn(directory, each) && liesIn(file, each),
      );
    /** Whether the file is one Novi keeps back. */
    const keptBack = async () => {
      // A root the operator placed inside a denied directory is the more
      // specific rule, so files under that root may be opened. No root opens
      // a private directory.
      for (const path of options.deniedDirectories ?? []) {
        const directory = await placeOfFolder(path);
        if (liesIn(file, directory) && !openedIn(directory, roots)) return true;
      }
      const own = options.ownFiles === undefined ? [] : [await placeOfFolder(options.ownFiles)];
      for (const path of options.privateDirectories ?? []) {
        const directory = await placeOfFolder(path);
        if (openedIn(directory, own)) continue;
        if (liesIn(file, directory) || (await liesInPartOf(file, directory))) return true;
      }
      return false;
    };
    let refused: boolean;
    try {
      refused = await keptBack();
    } catch {
      throw untold();
    }
    if (refused) {
      throw new NoviError(
        "forbidden",
        `"${given}" is in Novi's own data folder, which data sources may not read.`,
      );
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(real);
    } catch {
      throw new NoviError("datasource-unavailable", `Novi could not read "${given}".`);
    }
    if (!info.isFile()) {
      throw new NoviError("datasource-unavailable", `"${given}" is a folder, not a file.`);
    }
    return real;
  }

  return {
    resolveHost,
    resolveFile,
    sourceTimeZone: options.sourceTimeZone ?? "UTC",
    session: options.session ?? {},
    syntax(language) {
      const found = options.languages?.[language];
      if (found === undefined) {
        throw new NoviError(
          "unsupported",
          `Novi was not told how this engine writes ${language === "sql" ? "SQL" : language}, so it cannot check a statement in it. The engine's registration must give its dialect's syntax.`,
        );
      }
      return found;
    },
    ...(options.workDirectory === undefined ? {} : { workDirectory: options.workDirectory }),
  };
}
