import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.ts";
import { createAddressResolver } from "../src/http/client-address.ts";
import { DataDirectoryError, openDataDirectory } from "../src/platform/data-dir.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createPasswordHasher } from "../src/platform/passwords.ts";
import { createSecretBox, keyId } from "../src/platform/secret-box.ts";

const KEY_A = Buffer.alloc(32, 1);
const KEY_B = Buffer.alloc(32, 2);

function problems(env: Record<string, string>): string[] {
  try {
    loadConfig(env, "/srv/novi");
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
}

describe("configuration", () => {
  it("defaults to embedded mode on localhost:3000", () => {
    const config = loadConfig({}, "/srv/novi");
    expect(config).toMatchObject({
      mode: "embedded",
      port: 3000,
      host: "localhost",
      site: { origin: "http://localhost:3000", secure: false },
      dataDir: "/srv/novi/.novi",
      databaseUrl: null,
      secretKeys: [],
      logLevel: "info",
    });
    expect(config.sessions.idleMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(config.sessions.absoluteMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("reads every variable", () => {
    const config = loadConfig(
      {
        NOVI_PORT: "8080",
        NOVI_HOST: "0.0.0.0",
        NOVI_SITE_URL: "https://bi.example.com/",
        NOVI_DATA_DIR: "data",
        NOVI_DATABASE_URL: "postgres://novi:pw@db.internal:5432/novi",
        NOVI_SECRET_KEY: `${KEY_A.toString("base64")}, ${KEY_B.toString("base64url")}`,
        NOVI_FILE_ROOTS: "/data/files, ./samples",
        NOVI_ALLOWED_HOSTS: "db.internal, 10.0.0.0/8",
        NOVI_TRUSTED_PROXIES: "10.0.0.1, fd00::/8",
        NOVI_SIGN_IN_PROXIES: "10.0.0.7, 10.0.1.0/28, fd00::7",
        NOVI_SESSION_IDLE_DAYS: "1",
        NOVI_SESSION_MAX_DAYS: "2",
        NOVI_LOG_LEVEL: "debug",
      },
      "/srv/novi",
    );
    expect(config).toMatchObject({
      mode: "postgres",
      port: 8080,
      host: "0.0.0.0",
      site: { origin: "https://bi.example.com", secure: true },
      dataDir: "/srv/novi/data",
      fileRoots: ["/data/files", "/srv/novi/samples"],
      allowedHosts: ["db.internal", "10.0.0.0/8"],
      trustedProxies: ["10.0.0.1", "fd00::/8"],
      signInProxies: ["10.0.0.7", "10.0.1.0/28", "fd00::7"],
      logLevel: "debug",
    });
    expect(config.secretKeys).toEqual([KEY_A, KEY_B]);
  });

  it("names each wrong variable and says what it should be", () => {
    const found = problems({
      NOVI_PORT: "eighty",
      NOVI_SITE_URL: "https://bi.example.com/novi",
      NOVI_TRUSTED_PROXIES: "everyone",
      NOVI_LOG_LEVEL: "loud",
      NOVI_SESSION_IDLE_DAYS: "10",
      NOVI_SESSION_MAX_DAYS: "5",
    });
    expect(found).toHaveLength(5);
    expect(found[0]).toMatch(/^NOVI_PORT .*port number/);
    expect(found.join("\n")).toMatch(/NOVI_SITE_URL .*root of its host/);
    expect(found.join("\n")).toMatch(/NOVI_TRUSTED_PROXIES: "everyone"/);
    expect(found.join("\n")).toMatch(/NOVI_LOG_LEVEL/);
    expect(found.join("\n")).toMatch(/NOVI_SESSION_MAX_DAYS must be at least/);
  });

  it("lists no proxy to sign people in by itself, whatever others are trusted", () => {
    expect(loadConfig({ NOVI_TRUSTED_PROXIES: "10.0.0.1" }).signInProxies).toEqual([]);
  });

  it.each(["10.0.0.7", "10.0.0.0/24", "fd00::7", "fd00:0:0:1::/64", "::ffff:10.0.0.0/120"])(
    "takes a proxy that signs people in at %s",
    (entry) => {
      expect(loadConfig({ NOVI_SIGN_IN_PROXIES: entry }).signInProxies).toEqual([entry]);
    },
  );

  it.each([
    "0.0.0.0/0",
    "10.0.0.0/8",
    "172.17.0.0/16",
    "10.0.0.0/23",
    "::/0",
    "fd00::/63",
    // IPv4 written as IPv6: every address, and a /23.
    "::ffff:0:0/96",
    "::ffff:10.0.0.0/119",
  ])("refuses to have a whole network sign people in: %s", (entry) => {
    expect(problems({ NOVI_SIGN_IN_PROXIES: `10.0.0.7, ${entry}` })).toEqual([
      expect.stringMatching(/^NOVI_SIGN_IN_PROXIES: ".+" is too many machines.*own addresses/),
    ]);
  });

  it("refuses a proxy that signs people in by a name", () => {
    expect(problems({ NOVI_SIGN_IN_PROXIES: "auth.internal" })).toEqual([
      expect.stringMatching(/^NOVI_SIGN_IN_PROXIES: "auth.internal" is not an address/),
    ]);
  });

  it("requires a secret key with PostgreSQL, and never echoes secrets", () => {
    const found = problems({ NOVI_DATABASE_URL: "postgres://novi:hunter2@db/novi" });
    expect(found).toEqual([expect.stringMatching(/^NOVI_SECRET_KEY is required/)]);
    const bad = problems({
      NOVI_DATABASE_URL: "mysql://novi:hunter2@db/novi",
      NOVI_SECRET_KEY: "short-secret",
    });
    expect(bad.join("\n")).not.toContain("hunter2");
    expect(bad.join("\n")).not.toContain("short-secret");
    expect(bad).toHaveLength(2);
  });

  it("holds the cap on combined values within its ceiling", () => {
    expect(loadConfig({}, "/srv/novi").queries.combineValues).toBe(100_000);
    expect(
      loadConfig({ NOVI_COMBINE_MAX_VALUES: "5000000" }, "/srv/novi").queries.combineValues,
    ).toBe(5_000_000);
    expect(problems({ NOVI_COMBINE_MAX_VALUES: "5000001" })).toEqual([
      'NOVI_COMBINE_MAX_VALUES is "5000001"; it must be a whole number of values, 1 to 5000000.',
    ]);
  });

  it("lets synced sources sign in as the server only when the operator says so", () => {
    expect(loadConfig({}, "/srv/novi").syncServerCredentials).toBe(false);
    expect(
      loadConfig({ NOVI_SYNC_SERVER_CREDENTIALS: "true" }, "/srv/novi").syncServerCredentials,
    ).toBe(true);
    expect(problems({ NOVI_SYNC_SERVER_CREDENTIALS: "yes" })).toEqual([
      'NOVI_SYNC_SERVER_CREDENTIALS is "yes"; it must be true or false.',
    ]);
  });

  it("opens to synced sources only the places on this machine it names", () => {
    expect(loadConfig({}, "/srv/novi").syncLoopbackHttp).toEqual([]);
    expect(
      loadConfig(
        { NOVI_SYNC_LOOPBACK_HTTP: "127.0.0.1:3241, localhost:8080, [::1]:9000" },
        "/srv/novi",
      ).syncLoopbackHttp,
    ).toEqual([
      { host: "127.0.0.1", port: 3241 },
      { host: "localhost", port: 8080 },
      { host: "::1", port: 9000 },
    ]);
    for (const wrong of [
      "true",
      "127.0.0.1",
      "10.0.0.5:80",
      "internal.example:80",
      "127.0.0.1:0",
    ]) {
      const found = problems({ NOVI_SYNC_LOOPBACK_HTTP: wrong });
      expect(found, wrong).toEqual([
        expect.stringMatching(/^NOVI_SYNC_LOOPBACK_HTTP: .*such as 127\.0\.0\.1:3241/),
      ]);
    }
  });

  it("refuses site URLs that are not a plain origin", () => {
    expect(problems({ NOVI_SITE_URL: "ftp://bi.example.com" })).toHaveLength(1);
    expect(problems({ NOVI_SITE_URL: "https://user:pw@bi.example.com" })).toHaveLength(1);
    expect(problems({ NOVI_SITE_URL: "https://bi.example.com?x=1" })).toHaveLength(1);
    expect(problems({ NOVI_SITE_URL: "not a url" })).toHaveLength(1);
  });
});

describe("secret box", () => {
  const binding = { entity: "datasource", id: "0193-a", field: "password" };

  it("round-trips, with a fresh nonce each time", () => {
    const box = createSecretBox([KEY_A]);
    const one = box.seal("s3cret pässword", binding);
    const two = box.seal("s3cret pässword", binding);
    expect(one).not.toBe(two);
    expect(one.startsWith(`nv1.${keyId(KEY_A)}.`)).toBe(true);
    expect(one).not.toContain("s3cret");
    expect(box.open(one, binding)).toBe("s3cret pässword");
  });

  it("refuses a value moved to another record or field", () => {
    const box = createSecretBox([KEY_A]);
    const sealed = box.seal("pw", binding);
    expect(() => box.open(sealed, { ...binding, id: "0193-b" })).toThrow(/copied from another/);
    expect(() => box.open(sealed, { ...binding, field: "token" })).toThrow(/copied from another/);
  });

  it("refuses a changed value", () => {
    const box = createSecretBox([KEY_A]);
    const sealed = box.seal("pw", binding);
    const parts = sealed.split(".");
    const body = Buffer.from(parts[3]!, "base64url");
    body[0] = body[0]! ^ 1;
    parts[3] = body.toString("base64url");
    expect(() => box.open(parts.join("."), binding)).toThrow(/changed/);
  });

  it("says when a value was sealed with a key it does not have, and decrypts with older keys", () => {
    const old = createSecretBox([KEY_A]).seal("pw", binding);
    expect(() => createSecretBox([KEY_B]).open(old, binding)).toThrow(/NOVI_SECRET_KEY/);
    const rotated = createSecretBox([KEY_B, KEY_A]);
    expect(rotated.open(old, binding)).toBe("pw");
    expect(rotated.seal("pw", binding).split(".")[1]).toBe(keyId(KEY_B));
  });

  it("refuses values in an unknown form", () => {
    expect(() => createSecretBox([KEY_A]).open("nv9.x.y.z", binding)).toThrow(/form/);
  });
});

describe("password hashing", () => {
  const cheap = { ln: 4, r: 8, p: 1 };

  it("verifies the right password only", async () => {
    const hasher = createPasswordHasher({ cost: cheap });
    const hash = await hasher.hash("correct horse");
    expect(hash).toMatch(/^scrypt\$ln=4,r=8,p=1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(await hasher.verify("correct horse", hash)).toEqual({ ok: true, needsRehash: false });
    expect(await hasher.verify("correct horsf", hash)).toEqual({ ok: false, needsRehash: false });
    expect(await hasher.hash("correct horse")).not.toBe(hash);
  });

  it("asks for a rehash when the parameters changed", async () => {
    const old = await createPasswordHasher({ cost: cheap }).hash("pw-12345");
    const current = createPasswordHasher({ cost: { ln: 5, r: 8, p: 1 } });
    expect(await current.verify("pw-12345", old)).toEqual({ ok: true, needsRehash: true });
    expect(await current.verify("wrong", old)).toEqual({ ok: false, needsRehash: false });
  });

  it("treats Unicode forms of one password alike", async () => {
    const hasher = createPasswordHasher({ cost: cheap });
    const hash = await hasher.hash("café");
    expect((await hasher.verify("café", hash)).ok).toBe(true);
  });

  it("matches no password with text none can hold, though scrypt gives it one's hash", async () => {
    const hasher = createPasswordHasher({ cost: cheap });
    const plain = await hasher.hash("correct horse");
    // HMAC ends a short key with zero bytes, and half a character is hashed as U+FFFD.
    const replaced = await hasher.hash("correct horse\ufffd");
    for (const [password, hash] of [
      ["correct horse\0", plain],
      ["correct horse\0\0\0", plain],
      ["correct horse\ud83d", replaced],
    ] as const) {
      expect(await hasher.verify(password, hash)).toEqual({ ok: false, needsRehash: false });
    }
    expect((await hasher.verify("correct horse\ufffd", replaced)).ok).toBe(true);
  });

  it("refuses damaged hashes", async () => {
    const hasher = createPasswordHasher({ cost: cheap });
    expect((await hasher.verify("x", "plain-text")).ok).toBe(false);
    expect((await hasher.verify("x", "scrypt$ln=40,r=8,p=1$AAAA$AAAA")).ok).toBe(false);
  });

  it("bounds how many hashes wait", async () => {
    const hasher = createPasswordHasher({ cost: cheap, concurrency: 1, queueLimit: 1 });
    const results = await Promise.allSettled([
      hasher.hash("one"),
      hasher.hash("two"),
      hasher.hash("three"),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  });
});

describe("client address", () => {
  it("believes forwarding headers only from trusted proxies", () => {
    const resolve = createAddressResolver(["10.0.0.0/8", "fd00::/8"]);
    expect(resolve("203.0.113.5", "1.2.3.4")).toBe("203.0.113.5");
    expect(resolve("10.0.0.2", "198.51.100.7")).toBe("198.51.100.7");
    expect(resolve("10.0.0.2", "6.6.6.6, 198.51.100.7, 10.0.0.9")).toBe("198.51.100.7");
    expect(resolve("::ffff:10.0.0.2", "198.51.100.7")).toBe("198.51.100.7");
    expect(resolve("fd00::1", "2001:db8::1")).toBe("2001:db8::1");
    expect(resolve("10.0.0.2", undefined)).toBe("10.0.0.2");
    expect(resolve(null, "1.2.3.4")).toBeNull();
  });
});

describe("data directory", () => {
  const roots: string[] = [];
  const temp = async () => {
    const dir = await mkdtemp(join(tmpdir(), "novi-data-"));
    roots.push(dir);
    return dir;
  };
  afterAll(async () => {
    for (const dir of roots) await rm(dir, { recursive: true, force: true });
  });

  it("makes an owner-only key on first start and reads it after", async () => {
    const dir = await temp();
    const first = await openDataDirectory(dir, [], memoryLogger());
    expect(first.secretKeys[0]).toHaveLength(32);
    expect((await stat(join(dir, "secret.key"))).mode & 0o777).toBe(0o600);
    await first.release();
    const second = await openDataDirectory(dir, [], memoryLogger());
    expect(second.secretKeys[0]!.equals(first.secretKeys[0]!)).toBe(true);
    await second.release();
  });

  it("lets one process hold it at a time", async () => {
    const dir = await temp();
    const held = await openDataDirectory(dir, [], memoryLogger());
    await expect(openDataDirectory(dir, [], memoryLogger())).rejects.toThrow(DataDirectoryError);
    await held.release();
    const next = await openDataDirectory(dir, [], memoryLogger());
    await next.release();
  });

  it("refuses a directory that holds a database but no key", async () => {
    const dir = await temp();
    await mkdir(join(dir, "db"));
    await writeFile(join(dir, "db", "PG_VERSION"), "17");
    await expect(openDataDirectory(dir, [], memoryLogger())).rejects.toThrow(/no secret key/);
    // The lock was given up, so fixing the problem and starting again works.
    const directory = await openDataDirectory(dir, [KEY_A], memoryLogger());
    expect(directory.secretKeys).toEqual([KEY_A]);
    await directory.release();
  });
});
