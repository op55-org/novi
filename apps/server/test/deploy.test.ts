import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_COPY_LIMIT_GB } from "@novi/core";
import { describe, expect, it } from "vitest";
import { builtinChannels, createChannelRegistry } from "../src/channels/registry.ts";
import { loadConfig, settingNames, unknownSettings } from "../src/config.ts";
import { createHttpServer } from "../src/start.ts";
import { composeFile, interpolate } from "./support/compose.ts";
import { guideCommands } from "./support/guide.ts";
import { smtpServer } from "./support/smtp.ts";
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
  const compose = composeFile();
  const novi = fields(compose, "services", "novi");

  /**
   * The environment of the server's container, for a `deploy/.env` that says
   * `file` and a shell that says `shell`. Compose fills in its own file from
   * both, the shell's first; the container is given the lines of the first
   * alone.
   */
  function container(
    file: Record<string, string>,
    shell: Record<string, string> = {},
  ): Record<string, string> {
    expect(novi.env_file).toBe(".env");
    const own = Object.entries(fields(novi, "environment"));
    const inputs = { ...file, ...shell };
    return {
      ...file,
      ...Object.fromEntries(own.map(([name, value]) => [name, interpolate(String(value), inputs)])),
    };
  }

  const example = read("deploy/example.env");
  const filled = { ...variables(example), NOVI_DB_PASSWORD: "abc123", NOVI_SECRET_KEY: KEY };

  it("hands the server every setting written in deploy/.env, whichever it is", () => {
    for (const name of settingNames()) {
      // Which folder of the container is kept is this file's to say, not deploy/.env's.
      if (name === "NOVI_DATA_DIR") continue;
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
    expect(unknownSettings(env)).toEqual({ names: [], unnamed: 0 });
    expect(unknownSettings(filled)).toEqual({
      names: ["NOVI_DB_PASSWORD", "NOVI_PUBLISH"],
      unnamed: 0,
    });
  });

  it.each([
    ["NOVI_ALLOWED_HOSTS", "analytics.invalid", "allowedHosts", ["analytics.invalid"]],
    ["NOVI_TRUSTED_PROXIES", "192.0.2.0/24", "trustedProxies", ["192.0.2.0/24"]],
    ["NOVI_LOG_LEVEL", "error", "logLevel", "error"],
  ])(
    "hands the server %s from the file and from the shell, each alone",
    (name, given, as, read) => {
      // The example has a blank line for two of them, which must not win over the shell.
      const unsaid = Object.fromEntries(Object.entries(filled).filter(([key]) => key !== name));
      for (const file of [filled, unsaid]) {
        expect(loadConfig(container(file, { [name]: given }), "/app")).toMatchObject({
          [as]: read,
        });
      }
      expect(loadConfig(container({ ...filled, [name]: given }), "/app")).toMatchObject({
        [as]: read,
      });
      // The shell's is the one Compose takes where both say something.
      const both = container(
        { ...filled, [name]: name === "NOVI_LOG_LEVEL" ? "warn" : "10.0.0.1" },
        { [name]: given },
      );
      expect(loadConfig(both, "/app")).toMatchObject({ [as]: read });
    },
  );

  it.each(["NOVI_SITE_URL", "NOVI_SECRET_KEY"])("does not start without %s", (name) => {
    expect(() => container({ ...filled, [name]: "" })).toThrow(`Set ${name} in deploy/.env`);
  });

  it("asks for the database's password by name, too", () => {
    const password = String(at(compose, "services", "db", "environment", "POSTGRES_PASSWORD"));
    expect(() => interpolate(password, { ...filled, NOVI_DB_PASSWORD: "" })).toThrow(
      "Set NOVI_DB_PASSWORD in deploy/.env",
    );
  });

  it("publishes the port the server listens on", () => {
    const [port] = items(novi, "ports");
    expect(interpolate(String(port), filled)).toBe("127.0.0.1:3000:3000");
    expect(interpolate(String(port), { NOVI_PUBLISH: "80", NOVI_PORT: "8080" })).toBe("80:8080");
  });

  it("keeps the folder the server writes to, which its backup reads, whatever deploy/.env says", () => {
    for (const env of [filled, { ...filled, NOVI_DATA_DIR: "/elsewhere" }]) {
      const [volume] = items(novi, "volumes");
      const [name, folder] = interpolate(String(volume), env).split(":");
      expect(fields(compose, "volumes")).toHaveProperty(String(name));
      expect(container(env).NOVI_DATA_DIR).toBe(folder);
      const { dataDir, syncDir, filesDir } = loadConfig(container(env), "/app");
      expect(dataDir).toBe(folder);
      for (const kept of [syncDir, filesDir]) expect(kept.startsWith(`${folder}/`)).toBe(true);
      for (const heading of ["Backing up with PostgreSQL", "Restoring with PostgreSQL"]) {
        const archives = guideCommands(heading).filter((each) => each.includes("--entrypoint tar"));
        expect(archives, heading).toHaveLength(1);
        expect(archives[0]).toContain(` novi -C ${folder} `);
      }
    }
  });

  it.each(["Restoring one server", "Restoring with PostgreSQL"])(
    "is started by the guide's %s closed, and only then opened",
    async (heading) => {
      /** The commands that start a server, and the hosts each lets it reach; null where it says nothing. */
      const starts = (section: string) =>
        guideCommands(section)
          .filter((each) => / up -d$| run --name /.test(each))
          .map((each) => /NOVI_ALLOWED_HOSTS=(\S+)/.exec(each)?.[1] ?? null);
      const [closed, ...more] = starts(heading);
      expect(more).toEqual([]);
      expect(starts("Opening a restored server")).toEqual([null, null]);
      // A name no host has, so no relay is reached, the one on this machine neither.
      expect(closed).toMatch(/^[a-z]+\.invalid$/);
      const { allowedHosts } = loadConfig(
        container(filled, { NOVI_ALLOWED_HOSTS: closed ?? "" }),
        "/app",
      );
      const relay = await smtpServer();
      try {
        const smtp = createChannelRegistry(builtinChannels({ allowedHosts })).get("smtp");
        const person = { userId: "ada", name: "Ada", address: "ada@example.com" };
        for (const host of ["127.0.0.1", "localhost"]) {
          const value = { host, port: relay.port, security: "plain", from: "novi@example.com" };
          await expect(
            smtp?.test(value, person, new AbortController().signal),
          ).rejects.toMatchObject({ details: { kind: "blocked" } });
        }
        expect(relay.connections).toBe(0);
      } finally {
        relay.close();
      }
    },
  );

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

describe("the AWS template", () => {
  const template = parseYaml(read("deploy/aws/novi.yaml"));
  const resources = fields(template, "Resources");
  const properties = (name: string) => fields(resources, name, "Properties");
  const ref = (name: string): Yaml => ({ Ref: name });
  const attribute = (name: string): Yaml => ({ "Fn::GetAtt": name });

  /** Every collection in a value, itself included. */
  function* within(value: Yaml): Generator<Fields> {
    if (value === null || typeof value !== "object") return;
    if (!Array.isArray(value)) yield value;
    for (const each of Object.values(value)) yield* within(each);
  }

  it("has the load balancer end an idle connection before Novi does, which would be a 502", async () => {
    const attributes = items(properties("LoadBalancer"), "LoadBalancerAttributes") as Fields[];
    const idle = attributes.find((each) => each.Key === "idle_timeout.timeout_seconds")?.Value;
    const server = createHttpServer(async () => new Response());
    expect("keepAliveTimeout" in server && server.keepAliveTimeout).toBeGreaterThan(
      Number(idle) * 1000,
    );
  });

  it("refers only to parameters, resources, conditions, and mappings it has", () => {
    const parameters = fields(template, "Parameters");
    const names = new Set([...Object.keys(parameters), ...Object.keys(resources)]);
    const conditions = fields(template, "Conditions");
    const missing: string[] = [];
    const check = (name: string, known: boolean) => {
      if (!known) missing.push(name);
    };
    const named = (name: string) => check(name, name.startsWith("AWS::") || names.has(name));
    /** `Database.Endpoint.Port`: an attribute of a resource. */
    const attributed = (path: string) =>
      check(path, Object.hasOwn(resources, path.split(".", 1)[0] ?? ""));
    for (const part of within(template)) {
      if (typeof part.Ref === "string") named(part.Ref);
      const got = part["Fn::GetAtt"];
      if (typeof got === "string") attributed(got);
      const text = part["Fn::Sub"];
      if (typeof text === "string") {
        for (const [, name = ""] of text.matchAll(/\$\{([^}]+)\}/g)) {
          if (name.includes(".")) attributed(name);
          else named(name);
        }
      }
      const chosen = part["Fn::If"];
      if (Array.isArray(chosen)) {
        check(String(chosen[0]), Object.hasOwn(conditions, String(chosen[0])));
      }
    }
    for (const resource of Object.values(resources)) {
      for (const name of [(resource as Fields).DependsOn ?? []].flat()) {
        attributed(String(name));
      }
    }
    expect(missing).toEqual([]);

    // The console shows a parameter in no group apart from the others.
    const groups = items(
      template,
      "Metadata",
      "AWS::CloudFormation::Interface",
      "ParameterGroups",
    ).flatMap((group) => items(group, "Parameters"));
    expect([...groups].sort()).toEqual(Object.keys(parameters).sort());
  });

  const task = properties("TaskDefinition");
  const [container] = items(task, "ContainerDefinitions") as Fields[];

  /** The names and values the container is always given, and those a parameter adds. */
  const environment = items(container as Fields, "Environment").map((entry) => {
    const chosen = (entry as Fields)["Fn::If"];
    const given = (Array.isArray(chosen) ? chosen[1] : entry) as Fields;
    return { name: String(given.Name), value: given.Value, always: !Array.isArray(chosen) };
  });

  it("keeps what servers write on a file system all of them share", () => {
    const syncDir = environment.find(({ name }) => name === "NOVI_SYNC_DIR");
    expect(syncDir?.always).toBe(true);
    const mounts = items(container as Fields, "MountPoints") as Fields[];
    const mount = mounts.find((each) =>
      String(syncDir?.value).startsWith(`${each.ContainerPath}/`),
    );
    expect(mount?.ReadOnly).toBe(false);
    // Under /data the image's own volume would stand between.
    expect(String(mount?.ContainerPath)).not.toMatch(/^\/data(\/|$)/);

    const volumes = items(task, "Volumes") as Fields[];
    const volume = volumes.find((each) => each.Name === mount?.SourceVolume);
    expect(volume?.EFSVolumeConfiguration).toEqual({
      FilesystemId: ref("SharedFiles"),
      TransitEncryption: "ENABLED",
      AuthorizationConfig: { AccessPointId: ref("SharedFilesAccessPoint"), IAM: "ENABLED" },
    });
    expect(fields(resources, "SharedFiles").Type).toBe("AWS::EFS::FileSystem");
    expect(properties("SharedFilesAccessPoint")).toMatchObject({
      FileSystemId: ref("SharedFiles"),
      // The image's user (`USER node`), who makes the folders in it.
      PosixUser: { Uid: "1000", Gid: "1000" },
      RootDirectory: {
        CreationInfo: { OwnerUid: "1000", OwnerGid: "1000", Permissions: "0700" },
      },
    });
    expect(read("deploy/Dockerfile")).toMatch(/^USER node$/m);
  });

  it("writes no database over the network: syncs make their copies on the server's own disk", () => {
    const work = environment.find(({ name }) => name === "NOVI_SYNC_WORK_DIR");
    expect(work?.always).toBe(true);
    const mounts = items(container as Fields, "MountPoints") as Fields[];
    for (const { ContainerPath } of mounts) {
      expect(`${work?.value}/`.startsWith(`${ContainerPath}/`)).toBe(false);
    }
    // In the one folder the image gives the server's user (`deploy/Dockerfile`).
    expect(String(work?.value)).toMatch(/^\/data\//);
    expect(task.EphemeralStorage).toEqual({ SizeInGiB: ref("ServerDisk") });
    // Room for a source's largest copy, beside the image and what Novi keeps free.
    const disk = fields(template, "Parameters", "ServerDisk");
    expect(Number(disk.Default)).toBeGreaterThanOrEqual(2 * DEFAULT_COPY_LIMIT_GB);
    expect(disk).toMatchObject({ MinValue: 21, MaxValue: 200 });
  });

  it("encrypts the shared files, backs them up, and keeps them when the stack goes", () => {
    expect(properties("SharedFiles")).toMatchObject({
      Encrypted: true,
      BackupPolicy: { Status: "ENABLED" },
    });
    expect(fields(resources, "SharedFiles")).toMatchObject({
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  /**
   * Whether a policy of the file system's lets a role do `action`, as IAM
   * reads it: refused by any statement that denies it, else allowed by one
   * that allows it, or by an allow the role has itself. It knows the few
   * conditions the template uses, and fails on another.
   */
  function decided(
    who: { role: Yaml; allowedItself?: boolean },
    action: string,
    secure: boolean,
  ): "allowed" | "refused" {
    const applies = (statement: Fields) => {
      const principal = fields(statement, "Principal").AWS as Yaml;
      const actions = [statement.Action].flat() as string[];
      const conditions = Object.entries((statement.Condition ?? {}) as Fields).every(
        ([test, keys]) =>
          Object.entries(keys as Fields).every(([key, wanted]) => {
            if (test === "Bool" && key === "aws:SecureTransport") return wanted === String(secure);
            if (test === "StringNotEquals" && key === "aws:PrincipalArn")
              return !isDeepStrictEqual(wanted, who.role);
            throw new Error(`A condition this test does not know: ${test} ${key}.`);
          }),
      );
      return (
        (principal === "*" || isDeepStrictEqual(principal, who.role)) &&
        (actions.includes("*") || actions.includes(action)) &&
        conditions
      );
    };
    const statements = items(
      properties("SharedFiles"),
      "FileSystemPolicy",
      "Statement",
    ) as Fields[];
    const having = (effect: string) =>
      statements.some((each) => each.Effect === effect && applies(each));
    if (having("Deny")) return "refused";
    return having("Allow") || who.allowedItself === true ? "allowed" : "refused";
  }

  const servers = { role: attribute("TaskRole.Arn") };
  const migration = { role: attribute("MigrateRole.Arn") };
  /** A role elsewhere in the account whose own policy allows it every action on every file system. */
  const outsider = { role: "arn:aws:iam::123456789012:role/reports", allowedItself: true };
  it.each([
    ["the servers mount", servers, "ClientMount", true, "allowed"],
    ["the servers write", servers, "ClientWrite", true, "allowed"],
    ["the servers mount without TLS", servers, "ClientMount", false, "refused"],
    ["the servers act as root", servers, "ClientRootAccess", true, "refused"],
    ["the migration mounts", migration, "ClientMount", true, "refused"],
    [
      "the migration, given a policy, mounts",
      { ...migration, allowedItself: true },
      "ClientMount",
      true,
      "refused",
    ],
    ["another role mounts", outsider, "ClientMount", true, "refused"],
    ["another role writes", outsider, "ClientWrite", true, "refused"],
    ["another role acts as root", outsider, "ClientRootAccess", true, "refused"],
    ["another role mounts without TLS", outsider, "ClientMount", false, "refused"],
  ] as const)(
    "decides on the shared files, by their policy as it reads: %s",
    (_, who, action, secure, answer) => {
      expect(decided(who, `elasticfilesystem:${action}`, secure)).toBe(answer);
    },
  );

  it("gives the migration a role of its own, with nothing it may do and no shared files", () => {
    const migrate = properties("MigrateTaskDefinition");
    expect(migrate.TaskRoleArn).toEqual(attribute("MigrateRole.Arn"));
    expect(Object.keys(properties("MigrateRole"))).toEqual(["AssumeRolePolicyDocument"]);
    expect(migrate).not.toHaveProperty("Volumes");
    const [only] = items(migrate, "ContainerDefinitions") as Fields[];
    expect(only).not.toHaveProperty("MountPoints");
  });

  it("listens where the load balancer looks, which the settings file cannot change", () => {
    const given = Object.fromEntries(
      environment.filter(({ always }) => always).map(({ name, value }) => [name, value]),
    );
    const { host, port } = loadConfig({
      NOVI_HOST: String(given.NOVI_HOST),
      NOVI_PORT: String(given.NOVI_PORT),
    });
    expect(host).toBe("0.0.0.0");
    const [mapping] = items(container as Fields, "PortMappings") as Fields[];
    expect(Number(mapping?.ContainerPort)).toBe(port);
    expect(Number(properties("TargetGroup").Port)).toBe(port);
    const [balanced] = items(properties("Service"), "LoadBalancers") as Fields[];
    expect(Number(balanced?.ContainerPort)).toBe(port);
    const from = items(properties("ServiceSecurityGroup"), "SecurityGroupIngress") as Fields[];
    expect(from.map(({ FromPort, ToPort }) => [Number(FromPort), Number(ToPort)])).toEqual([
      [port, port],
    ]);
  });

  it("lets only the service's tasks reach them, over TLS", () => {
    expect(items(properties("SharedFilesSecurityGroup"), "SecurityGroupIngress")).toEqual([
      {
        IpProtocol: "tcp",
        FromPort: 2049,
        ToPort: 2049,
        SourceSecurityGroupId: ref("ServiceSecurityGroup"),
        Description: "NFS from the Novi servers",
      },
    ]);
    expect(items(properties("SharedFiles"), "FileSystemPolicy", "Statement")).toEqual([
      {
        Effect: "Allow",
        Principal: { AWS: attribute("TaskRole.Arn") },
        Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"],
        Condition: { Bool: { "aws:SecureTransport": "true" } },
      },
      {
        Effect: "Deny",
        Principal: { AWS: "*" },
        Action: [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
          "elasticfilesystem:ClientRootAccess",
        ],
        Condition: { StringNotEquals: { "aws:PrincipalArn": attribute("TaskRole.Arn") } },
      },
      {
        Effect: "Deny",
        Principal: { AWS: "*" },
        Action: "*",
        Condition: { Bool: { "aws:SecureTransport": "false" } },
      },
    ]);
    expect(task.TaskRoleArn).toEqual(attribute("TaskRole.Arn"));
  });

  it("gives every subnet the servers run in a way to them, before a server starts", () => {
    const targets = Object.entries(resources).filter(
      ([, each]) => (each as Fields).Type === "AWS::EFS::MountTarget",
    );
    const subnets = items(
      properties("Service"),
      "NetworkConfiguration",
      "AwsvpcConfiguration",
      "Subnets",
    );
    expect(targets.map(([name]) => at(properties(name), "SubnetId"))).toEqual(subnets);
    for (const [name] of targets) {
      expect(properties(name)).toMatchObject({
        FileSystemId: ref("SharedFiles"),
        SecurityGroups: [ref("SharedFilesSecurityGroup")],
      });
      expect(items(resources, "Service", "DependsOn")).toContain(name);
    }
  });

  it("names only settings the server has, and the secret ones as secrets", () => {
    const names = Object.values(resources).flatMap((resource) => {
      const definitions = (resource as Fields).Properties as Fields | undefined;
      if (!Array.isArray(definitions?.ContainerDefinitions)) return [];
      return (definitions.ContainerDefinitions as Fields[]).flatMap((each) =>
        [...within([each.Environment ?? [], each.Secrets ?? []])].flatMap((entry) =>
          typeof entry.Name === "string" ? [entry.Name] : [],
        ),
      );
    });
    const known = new Set(settingNames());
    expect(names.filter((name) => !known.has(name))).toEqual([]);

    const secret = ["NOVI_DATABASE_URL", "NOVI_SECRET_KEY"];
    const secrets = items(container as Fields, "Secrets") as Fields[];
    expect(secrets.map(({ Name }) => Name)).toEqual(secret);
    expect(environment.map(({ name }) => name).filter((name) => secret.includes(name))).toEqual([]);
  });

  it("takes every other setting from a file, which its servers' role to start may read", () => {
    expect((container as Fields).EnvironmentFiles).toEqual({
      "Fn::If": [
        "HasSettingsFile",
        [{ Type: "s3", Value: ref("SettingsFileArn") }],
        ref("AWS::NoValue"),
      ],
    });
    const reads = [...within(at(properties("ExecutionRole"), "Policies"))].filter(
      (each) => typeof each.Action === "string" && each.Action.startsWith("s3:"),
    );
    expect(reads).toEqual([
      { Effect: "Allow", Action: "s3:GetObject", Resource: ref("SettingsFileArn") },
      {
        Effect: "Allow",
        Action: "s3:GetBucketLocation",
        Resource: { "Fn::Select": [0, { "Fn::Split": ["/", ref("SettingsFileArn")] }] },
      },
    ]);
    const pattern = new RegExp(
      String(at(template, "Parameters", "SettingsFileArn", "AllowedPattern")),
    );
    expect(pattern.test("")).toBe(true);
    expect(pattern.test("arn:aws:s3:::acme-config/novi/novi.env")).toBe(true);
    expect(pattern.test("arn:aws:s3:::acme-config/novi.txt")).toBe(false);
    expect(pattern.test("s3://acme-config/novi.env")).toBe(false);
  });

  it("is told of in the guide with the settings the file cannot change", () => {
    const guide = read("docs/running.md");
    const start = guide.indexOf("### Other settings on AWS");
    const section = guide.slice(start, guide.indexOf("\n### ", start + 1));
    const fixed =
      /The template itself sets ([^.]+)\./.exec(section.replace(/\s+/g, " "))?.[1] ?? "";
    const secrets = (items(container as Fields, "Secrets") as Fields[]).map(({ Name }) => Name);
    expect([...fixed.matchAll(/`(NOVI_\w+)`/g)].map((match) => match[1]).sort()).toEqual(
      [...environment.filter(({ always }) => always).map(({ name }) => name), ...secrets].sort(),
    );
  });
});
