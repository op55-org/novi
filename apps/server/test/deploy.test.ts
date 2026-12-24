import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig, settingNames, unknownSettings } from "../src/config.ts";
import { parseYaml, type Yaml } from "./support/yaml.ts";

/**
 * The files Novi is deployed from (`deploy/`), held to the server they
 * start: every setting an operator writes reaches it, and what it writes to
 * disk is kept. They are read here, not run: whether Docker and AWS take
 * them is shown only by Docker and AWS.
 */

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

type Fields = { [key: string]: Yaml };

/** The collection at `path` of a document, which must be there. */
function at(value: Yaml, ...path: (string | number)[]): Yaml {
  let held = value;
  for (const key of path) {
    const next = held !== null && typeof held === "object" ? (held as Fields)[key] : undefined;
    if (next === undefined) throw new Error(`There is no ${path.join(".")}.`);
    held = next;
  }
  return held;
}
const fields = (value: Yaml, ...path: (string | number)[]) => at(value, ...path) as Fields;
const items = (value: Yaml, ...path: (string | number)[]) => at(value, ...path) as Yaml[];

/** The variables of a file of settings, one `NAME=value` a line. */
function variables(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const found = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (found) out[found[1] as string] = found[2] as string;
  }
  return out;
}

const KEY = Buffer.alloc(32, 5).toString("base64");

describe("the compose file", () => {
  const compose = parseYaml(read("deploy/compose.yaml"));
  const novi = fields(compose, "services", "novi");

  /** `text` with its variables filled in from `env`, as Compose fills them in. */
  function interpolate(text: string, env: Record<string, string>): string {
    const start = text.indexOf("${");
    if (start < 0) return text;
    let depth = 0;
    let end = start + 1;
    for (; end < text.length; end++) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}" && --depth === 0) break;
    }
    const inner = /^([A-Z0-9_]+)(?::([-?])(.*))?$/.exec(text.slice(start + 2, end));
    if (!inner) throw new Error(`Not a form this test reads: ${text}`);
    const [, name = "", how, rest = ""] = inner;
    let value = env[name] ?? "";
    if (value === "" && how === "?") throw new Error(rest);
    if (value === "" && how === "-") value = interpolate(rest, env);
    return text.slice(0, start) + value + interpolate(text.slice(end + 1), env);
  }

  /** The environment of the server's container, for a `deploy/.env` that says `env`. */
  function container(env: Record<string, string>): Record<string, string> {
    expect(novi.env_file).toBe(".env");
    const own = Object.entries(fields(novi, "environment"));
    return {
      ...env,
      ...Object.fromEntries(own.map(([name, value]) => [name, interpolate(String(value), env)])),
    };
  }

  const example = read("deploy/example.env");
  const filled = { ...variables(example), NOVI_DB_PASSWORD: "abc123", NOVI_SECRET_KEY: KEY };

  it("hands the server every setting written in deploy/.env, whichever it is", () => {
    for (const name of settingNames()) {
      expect({ [name]: container({ ...filled, [name]: "as written" })[name] }).toEqual({
        [name]: "as written",
      });
    }
    // Not only Novi's own: Node reads this one.
    expect(container({ ...filled, NODE_OPTIONS: "--max-old-space-size=1024" }).NODE_OPTIONS).toBe(
      "--max-old-space-size=1024",
    );
  });

  it("starts a server from the example filled in, which knows every setting it is given", () => {
    const env = container(filled);
    expect(loadConfig(env, "/app")).toMatchObject({
      mode: "postgres",
      databaseUrl: "postgres://novi:abc123@db:5432/novi",
      host: "0.0.0.0",
      port: 3000,
      dataDir: "/data",
      syncDir: "/data/synced",
      allowedHosts: [],
      trustedProxies: [],
    });
    // The two the file reads itself are not the server's, and it does not say that they are unknown.
    expect(unknownSettings(env)).toEqual([]);
    expect(JSON.stringify(unknownSettings(filled))).toBe('["NOVI_DB_PASSWORD","NOVI_PUBLISH"]');
  });

  it.each(["NOVI_SITE_URL", "NOVI_SECRET_KEY"])("does not start without %s", (name) => {
    expect(() => container({ ...filled, [name]: "" })).toThrow(`Set ${name} in deploy/.env`);
  });

  it("asks for the database's password by name, too", () => {
    const password = String(at(compose, "services", "db", "environment", "POSTGRES_PASSWORD"));
    expect(() => interpolate(password, { ...filled, NOVI_DB_PASSWORD: "" })).toThrow(
      "Set NOVI_DB_PASSWORD in deploy/.env",
    );
  });

  it("publishes the port the server listens on, and keeps the folder it writes to", () => {
    const [port] = items(novi, "ports");
    const [volume] = items(novi, "volumes");
    expect(interpolate(String(port), filled)).toBe("127.0.0.1:3000:3000");
    expect(interpolate(String(port), { NOVI_PUBLISH: "80", NOVI_PORT: "8080" })).toBe("80:8080");
    expect(interpolate(String(volume), filled)).toBe("files:/data");
    expect(fields(compose, "volumes")).toHaveProperty("files");
  });

  describe("its example of settings", () => {
    const lines = example.split("\n");
    /** Each setting it shows, given or behind a `#`, with where it stands. */
    const shown = lines.flatMap((line, index) => {
      const found = /^(#?)([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      return found ? [{ name: found[2] as string, value: found[3] as string, index }] : [];
    });

    it("names only settings the server or the compose file reads, each under a line that explains it", () => {
      const read = new Set([
        ...settingNames(),
        "NOVI_DB_PASSWORD",
        "NOVI_PUBLISH",
        // Node's.
        "NODE_OPTIONS",
      ]);
      expect(shown.map(({ name }) => name).filter((name) => !read.has(name))).toEqual([]);
      expect(new Set(shown.map(({ name }) => name)).size).toBe(shown.length);
      for (const { name, index } of shown) {
        let above = index - 1;
        while (shown.some((each) => each.index === above)) above--;
        expect(lines[above], name).toMatch(/^# \S.*\.$/);
      }
    });

    it("shows what the server does without them", () => {
      const without = loadConfig(container(filled), "/app");
      // An address and a folder of the operator's have no default to show.
      const examples = ["NOVI_DATABASE_URL", "NOVI_FILE_ROOTS", "NODE_OPTIONS"];
      for (const { name, value, index } of shown) {
        if (!lines[index]?.startsWith("#") || examples.includes(name)) continue;
        const given = loadConfig(container({ ...filled, [name]: value }), "/app");
        if (name === "NOVI_QUERY_HELD_RESULTS_MB") {
          expect(given.queries.heldResultBytes).toBe(4 * without.queries.maxResultBytes);
        } else {
          expect({ [name]: given }).toEqual({ [name]: without });
        }
      }
    });
  });
});
