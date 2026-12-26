import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createConnectContext, type HostLookup, splitList } from "../src/index.ts";

/** A resolver that knows a few made-up names. */
const lookup: HostLookup = async (host) => {
  const table: Record<string, string[]> = {
    "db.example.com": ["10.1.2.3"],
    "replica.example.com": ["10.1.2.4"],
    "example.com": ["93.184.0.10"],
    "metadata.internal": ["169.254.169.254"],
    "sneaky.example.com": ["::ffff:169.254.169.254"],
    "mixed.example.com": ["169.254.170.2", "10.9.9.9"],
    "v6.example.com": ["fd00:ec2::254"],
    "public.example.org": ["203.0.113.7"],
  };
  const addresses = table[host];
  if (addresses === undefined) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error("Expected a refusal");
}

describe("resolveHost without an allow list", () => {
  const context = createConnectContext({ lookup });

  it.each([
    ["db.example.com", "10.1.2.3", 4],
    ["127.0.0.1", "127.0.0.1", 4],
    ["::1", "0:0:0:0:0:0:0:1", 6],
    ["[::1]", "0:0:0:0:0:0:0:1", 6],
    ["192.168.1.20", "192.168.1.20", 4],
    ["public.example.org", "203.0.113.7", 4],
    ["mixed.example.com", "10.9.9.9", 4],
  ])("allows %s and returns the address checked", async (host, address, family) => {
    await expect(context.resolveHost(host, 5432)).resolves.toEqual({ address, family });
  });

  it.each([
    ["169.254.169.254", "forbidden"],
    ["169.254.170.2", "forbidden"],
    ["169.254.0.1", "forbidden"],
    ["fe80::1", "forbidden"],
    ["fd00:ec2::254", "forbidden"],
    ["::ffff:169.254.169.254", "forbidden"],
    ["::ffff:a9fe:a9fe", "forbidden"],
    ["64:ff9b::169.254.169.254", "forbidden"],
    ["100.100.100.200", "forbidden"],
    ["0.0.0.0", "forbidden"],
    ["224.0.0.1", "forbidden"],
    ["metadata.internal", "forbidden"],
    ["sneaky.example.com", "forbidden"],
    ["v6.example.com", "forbidden"],
    ["nowhere.example.com", "datasource-unavailable"],
    ["", "datasource-unavailable"],
  ])("refuses %s with %s", async (host, code) => {
    const error = await refusal(context.resolveHost(host, 5432));
    expect(error.code).toBe(code);
    expect(error.message.length).toBeGreaterThan(20);
  });

  it("refuses ports out of range", async () => {
    for (const port of [0, -1, 65_536, 1.5, Number.NaN]) {
      expect((await refusal(context.resolveHost("db.example.com", port))).code).toBe(
        "datasource-unavailable",
      );
    }
  });

  it("names the reason in the message", async () => {
    const error = await refusal(context.resolveHost("169.254.169.254", 80));
    expect(error.message).toMatch(/link-local/);
  });
});

describe("resolveHost for a service, which reaches public addresses", () => {
  const context = createConnectContext({ lookup });
  const forService = (host: string) => context.resolveHost(host, 443, { privateAllowed: false });

  it.each([
    ["93.184.0.10", "93.184.0.10", 4],
    ["2606:4700::1111", "2606:4700:0:0:0:0:0:1111", 6],
    // 6to4 of a public address: connected to as itself, judged as both.
    ["2002:5db8:d822::1", "2002:5db8:d822:0:0:0:0:1", 6],
    // The well-known NAT64 prefix stands for the IPv4 address, which Novi connects to.
    ["64:ff9b::5db8:d822", "93.184.216.34", 4],
  ])("reaches %s, at %s", async (host, address, family) => {
    await expect(forService(host)).resolves.toEqual({ address, family });
  });

  it.each([
    // IANA's special-purpose registries: not globally reachable.
    "192.0.0.8",
    "192.0.2.1",
    "192.88.99.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.7",
    "240.0.0.1",
    "2001:db8::1",
    "3fff::1",
    "2001:2::1",
    "64:ff9b:1::a00:1",
    // Outside IPv6's global unicast space.
    "fec0::1",
    "100::1",
    "5f00::1",
    "fd12:3456::1",
    // 6to4 and Teredo carrying private addresses (10.0.0.1; Teredo inverts its bits).
    "2002:a00:1::1",
    "2001:0:4136:e378:8000:63bf:f5ff:fffe",
  ])("treats %s as not public: reached only where the operator names it", async (host) => {
    const error = await refusal(forService(host));
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/private network or this machine/);
  });

  it.each([
    ["168.63.129.16", /cloud metadata service/],
    ["::ffff:168.63.129.16", /cloud metadata service/],
    ["2002:a83f:8110::1", /cloud metadata service/],
    ["2002:a9fe:a9fe::1", /link-local/],
    ["2001:0:4136:e378:8000:63bf:5601:5601", /link-local/],
  ])("never reaches %s, whatever is allowed", async (host, why) => {
    const allowing = createConnectContext({
      allowedHosts: ["168.63.0.0/16", "2002::/16", "2001::/32", "::/0"],
      lookup,
    });
    for (const privateAllowed of [true, false]) {
      const error = await refusal(allowing.resolveHost(host, 80, { privateAllowed }));
      expect(error.code).toBe("forbidden");
      expect(error.message).toMatch(why);
    }
  });
});

describe("resolveHost with an allow list", () => {
  const context = createConnectContext({
    lookup,
    allowedHosts: splitList("db.example.com, .corp.example.net, *.example.org, 10.9.0.0/16, ::1"),
  });

  it.each([
    ["db.example.com", "10.1.2.3"],
    ["public.example.org", "203.0.113.7"],
    ["10.9.1.1", "10.9.1.1"],
    ["::1", "0:0:0:0:0:0:0:1"],
    ["mixed.example.com", "10.9.9.9"],
  ])("allows %s", async (host, address) => {
    await expect(context.resolveHost(host, 3306)).resolves.toMatchObject({ address });
  });

  it.each(["replica.example.com", "127.0.0.1", "10.8.0.1", "192.168.0.1", "example.com"])(
    "refuses %s, which the list leaves out",
    async (host) => {
      const error = await refusal(context.resolveHost(host, 3306));
      expect(error.code).toBe("forbidden");
      expect(error.message).toMatch(/NOVI_ALLOWED_HOSTS/);
    },
  );

  it("still refuses metadata addresses a name on the list resolves to", async () => {
    const allowing = createConnectContext({
      lookup,
      allowedHosts: ["metadata.internal", "169.254.0.0/16"],
    });
    expect((await refusal(allowing.resolveHost("metadata.internal", 80))).code).toBe("forbidden");
    expect((await refusal(allowing.resolveHost("169.254.169.254", 80))).code).toBe("forbidden");
  });

  it("matches a domain entry with a leading dot to the domain itself", async () => {
    const domain = createConnectContext({ lookup, allowedHosts: [".example.com"] });
    await expect(domain.resolveHost("example.com", 5432)).resolves.toBeDefined();
    const subdomains = createConnectContext({ lookup, allowedHosts: ["*.example.com"] });
    expect((await refusal(subdomains.resolveHost("example.com", 5432))).code).toBe("forbidden");
    await expect(subdomains.resolveHost("db.example.com", 5432)).resolves.toBeDefined();
  });

  it("refuses an entry it cannot read", () => {
    expect(() => createConnectContext({ allowedHosts: ["db example"] })).toThrow(
      /NOVI_ALLOWED_HOSTS/,
    );
  });
});

describe("resolveFile", () => {
  const base = mkdtempSync(join(tmpdir(), "novi-context-"));
  const root = join(base, "data");
  const outside = join(base, "outside");
  const own = join(root, "novi");
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(own);
  writeFileSync(join(root, "shop.db"), "x");
  writeFileSync(join(outside, "secret.db"), "x");
  writeFileSync(join(own, "app.db"), "x");
  symlinkSync(join(outside, "secret.db"), join(root, "link.db"));
  symlinkSync(join(root, "shop.db"), join(outside, "link-in.db"));
  mkdirSync(join(root, "folder"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const context = createConnectContext({ fileRoots: [root], deniedDirectories: [own] });

  it("allows a file under a root and returns its real path", async () => {
    const real = await context.resolveFile(join(root, "shop.db"));
    expect(real.endsWith(join("data", "shop.db"))).toBe(true);
  });

  it("follows links and judges where they lead", async () => {
    expect((await refusal(context.resolveFile(join(root, "link.db")))).code).toBe("forbidden");
    await expect(context.resolveFile(join(outside, "link-in.db"))).resolves.toMatch(/shop\.db$/);
  });

  it.each([
    ["a file outside the roots", () => join(outside, "secret.db"), "forbidden", /NOVI_FILE_ROOTS/],
    [
      "a way out of a root",
      () => join(root, "..", "outside", "secret.db"),
      "forbidden",
      /NOVI_FILE_ROOTS/,
    ],
    ["Novi's own data", () => join(own, "app.db"), "forbidden", /own data folder/],
    ["a missing file", () => join(root, "missing.db"), "datasource-unavailable", /no file/],
    ["a folder", () => join(root, "folder"), "datasource-unavailable", /folder/],
    ["a relative path", () => "shop.db", "datasource-unavailable", /full path/],
  ])("refuses %s", async (_, path, code, message) => {
    const error = await refusal(context.resolveFile(path()));
    expect(error.code).toBe(code);
    expect(error.message).toMatch(message);
  });

  it("says where a missing file was looked for, that it must be on that server, and where", async () => {
    const missing = join(root, "missing.db");
    const error = await refusal(context.resolveFile(missing));
    expect(error.message).toBe(
      `Novi looked for "${missing}" on the server that runs it, and there is no file there. The file must be on that server, or mounted into its container, in one of these folders: ${root}.`,
    );
    const elsewhere = await refusal(context.resolveFile(join(outside, "secret.db")));
    expect(elsewhere.message).toContain(`may open files from: ${root}.`);
  });

  it("refuses every file when the operator lists no roots", async () => {
    const closed = createConnectContext({});
    const error = await refusal(closed.resolveFile(join(root, "shop.db")));
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/NOVI_FILE_ROOTS/);
  });
});

describe("resolveFile with a root inside a denied directory", () => {
  const base = mkdtempSync(join(tmpdir(), "novi-context-nested-"));
  const own = join(base, "novi");
  const files = join(own, "files");
  mkdirSync(files, { recursive: true });
  mkdirSync(join(own, "db"));
  writeFileSync(join(files, "sample.sqlite"), "x");
  writeFileSync(join(own, "secret.key"), "x");
  writeFileSync(join(own, "db", "data"), "x");
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("opens files under the root, and nothing else of the denied directory", async () => {
    const context = createConnectContext({ fileRoots: [files], deniedDirectories: [own] });
    await expect(context.resolveFile(join(files, "sample.sqlite"))).resolves.toMatch(
      /sample\.sqlite$/,
    );
    expect((await refusal(context.resolveFile(join(own, "secret.key")))).code).toBe("forbidden");
    expect((await refusal(context.resolveFile(join(own, "db", "data")))).code).toBe("forbidden");
  });

  it("does not open the denied directory because it was listed as a root itself", async () => {
    const context = createConnectContext({ fileRoots: [own, files], deniedDirectories: [own] });
    await expect(context.resolveFile(join(files, "sample.sqlite"))).resolves.toBeDefined();
    expect((await refusal(context.resolveFile(join(own, "secret.key")))).message).toMatch(
      /own data folder/,
    );
    const parent = createConnectContext({ fileRoots: [base], deniedDirectories: [own] });
    expect((await refusal(parent.resolveFile(join(files, "sample.sqlite")))).code).toBe(
      "forbidden",
    );
  });
});

describe("resolveFile with private directories", () => {
  const base = mkdtempSync(join(tmpdir(), "novi-context-private-"));
  const data = join(base, "novi");
  const files = join(data, "files");
  const copies = join(base, "shared", "synced");
  const source = join(copies, "0193b000-0000-7000-8000-000000000001");
  for (const folder of [source, files, join(files, "copies"), join(data, "exports")]) {
    mkdirSync(folder, { recursive: true });
  }
  for (const file of [
    join(source, "copy.duckdb"),
    join(files, "sample.sqlite"),
    join(files, "copies", "copy.duckdb"),
    join(data, "exports", "sales.db"),
  ]) {
    writeFileSync(file, "x");
  }
  symlinkSync(source, join(base, "warehouse"));
  symlinkSync(join(base, "shared"), join(base, "moved"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const code = (context: ReturnType<typeof createConnectContext>, path: string) =>
    context.resolveFile(path).then(
      () => "opened",
      (error: { code: string }) => error.code,
    );

  it.each([
    ["the folder above them", () => [base]],
    ["them", () => [copies]],
    ["a folder in them", () => [source]],
    ["a folder in them and the one above", () => [base, source]],
    ["a link to a folder in them", () => [join(base, "warehouse")]],
  ])("opens nothing in them for a root that names %s", async (_, roots) => {
    // Named by the operator through a link themselves.
    const context = createConnectContext({
      fileRoots: roots(),
      privateDirectories: [join(base, "moved", "synced")],
    });
    expect(await code(context, join(source, "copy.duckdb"))).toBe("forbidden");
    expect(await code(context, join(base, "warehouse", "copy.duckdb"))).toBe("forbidden");
  });

  it("opens the data directory's own files though they lie inside one, and nothing else there", async () => {
    const context = createConnectContext({
      fileRoots: [files, join(data, "exports")],
      deniedDirectories: [data],
      privateDirectories: [data],
      ownFiles: files,
    });
    expect(await code(context, join(files, "sample.sqlite"))).toBe("opened");
    expect(await code(context, join(data, "exports", "sales.db"))).toBe("forbidden");
  });

  it("opens nothing of one that lies inside the data directory's own files", async () => {
    const context = createConnectContext({
      fileRoots: [files, join(files, "copies")],
      deniedDirectories: [data],
      privateDirectories: [join(files, "copies")],
      ownFiles: files,
    });
    expect(await code(context, join(files, "sample.sqlite"))).toBe("opened");
    expect(await code(context, join(files, "copies", "copy.duckdb"))).toBe("forbidden");
  });
});

describe("splitList", () => {
  it("splits on commas and drops blanks", () => {
    expect(splitList(" a, b ,,c ")).toEqual(["a", "b", "c"]);
    expect(splitList(undefined)).toEqual([]);
  });
});

describe("sourceTimeZone", () => {
  it("is UTC unless given", () => {
    expect(createConnectContext().sourceTimeZone).toBe("UTC");
    expect(createConnectContext({ sourceTimeZone: "Europe/Podgorica" }).sourceTimeZone).toBe(
      "Europe/Podgorica",
    );
  });
});
