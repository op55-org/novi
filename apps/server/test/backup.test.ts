import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  authRoutes,
  call,
  col,
  dashboardRoutes,
  datasourceRoutes,
  type Expr,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  runRoutes,
  subscriptionRoutes,
  uploadRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NoviApp } from "../src/app.ts";
import { openEmbeddedDatabase } from "../src/db/database.ts";
import { POSTGRES_PROGRAMS, POSTGRES_URL } from "./support/cluster.ts";
import { handedOn, serverVolume } from "./support/compose.ts";
import { guideCommands } from "./support/guide.ts";
import { type FreshDatabase, freshDatabase, hasPostgres, testSession } from "./support/postgres.ts";
import { runEvents, runResult } from "./support/sample-world.ts";
import { TestClient } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";
import { confirmed } from "./support/subscribing.ts";
import { listedTables } from "./support/tables.ts";

/**
 * A backup restores. Each test fills an installation, a server of its own
 * process, then follows the guide's own commands ("Backups" in
 * `docs/running.md`), read from the guide, and asks the restored server
 * what was asked of the first. A command the test does not know fails it.
 * A report is due in the backup, and the restored server must send it to no
 * one: its relay counts who connects.
 *
 * There is no Docker here: a container's command is run on this machine
 * instead, on the folder and the database that stand for the container's
 * (`Installation`). That Docker runs them as written is not shown by this.
 */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const STAND_IN = new URL(
  "../../../packages/connectors/test/support/analytics-standin.ts",
  import.meta.url,
).href;

const PERSON = {
  email: "ada@example.com",
  name: "Ada",
  password: "a long password of Ada's",
};

/** This process's environment without settings of Novi's: a server starts with those its test gives. */
const OUTSIDE = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("NOVI_")),
);

const newKey = () => randomBytes(32).toString("base64");

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("No port.");
  return address.port;
}

/** Asks `ask` every quarter of a second until it answers something, for at most two minutes. */
async function until<T>(what: string, ask: () => Promise<T | null>): Promise<T> {
  const end = Date.now() + 120_000;
  for (;;) {
    const answer = await ask();
    if (answer !== null) return answer;
    if (Date.now() > end) throw new Error(`${what} did not happen within two minutes.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Runs a program to its end, its input and output a file's where one is named; rejects with what it said. */
async function run(
  program: string,
  args: readonly string[],
  options: {
    env?: Record<string, string>;
    from?: string | undefined;
    to?: string | undefined;
  } = {},
): Promise<void> {
  const input = options.from === undefined ? null : await open(options.from, "r");
  const output = options.to === undefined ? null : await open(options.to, "w");
  try {
    const child = spawn(program, args, {
      env: { ...OUTSIDE, ...options.env },
      stdio: [input?.fd ?? "ignore", output?.fd ?? "pipe", "pipe"],
    });
    let said = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      said += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      said += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw new Error(`${program} ${args.join(" ")} ended with ${code}: ${said}`);
  } finally {
    await input?.close();
    await output?.close();
  }
}

const servers = new Set<ChildProcess>();
const databases: FreshDatabase[] = [];
let root = "";
let service: { origin: string; token: string };
let serviceProcess: ChildProcess;
/** The mail relay reports go through. */
let relay: Awaited<ReturnType<typeof smtpServer>>;

/**
 * An Azure DevOps Server to sync from, as a program of its own: it is the
 * connectors' test support, which this package does not import. It ends
 * when this process does.
 */
const SERVICE = `
const { AnalyticsStandIn, Organization } = await import(process.argv[1]);
const now = Date.now();
const organization = new Organization({
  projects: 1, itemsPerProject: 12, revisionsPerItem: 2, users: 3,
  start: now - 30 * 86_400_000, now, boardDays: 5,
});
const service = await new AnalyticsStandIn(organization, {
  collection: ["tfs", "DefaultCollection"],
}).start();
process.stdout.write(
  JSON.stringify({ origin: service.origin, token: service.options.token }) + "\\n",
);
process.stdin.on("end", () => process.exit(0)).resume();
`;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "novi-backup-"));
  relay = await smtpServer();
  const child = spawn(process.execPath, ["--input-type=module", "-e", SERVICE, STAND_IN], {
    env: OUTSIDE,
    stdio: ["pipe", "pipe", "inherit"],
  });
  serviceProcess = child;
  service = await new Promise((resolve, reject) => {
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => {
      said += chunk.toString();
      if (said.includes("\n")) resolve(JSON.parse(said) as typeof service);
    });
    child.on("exit", (code) => reject(new Error(`The service to sync from ended with ${code}.`)));
  });
});

afterAll(async () => {
  for (const child of servers) child.kill("SIGKILL");
  serviceProcess?.stdin?.end();
  relay?.close();
  for (const database of databases) await database.drop();
  await rm(root, { recursive: true, force: true });
});

/** A line of a server's log. */
interface Logged {
  level: string;
  msg: string;
}

/** What the compose file keeps of the server's container. */
const KEPT = serverVolume();
const COMPOSE = "docker compose -f deploy/compose.yaml ";
/** A setting written before a command. */
const GIVEN = /^(NOVI_[A-Z_]+)=(\S+)\s+/;

/**
 * One installation: a server's process, and the folder and database that
 * stand for its container's volume and the `db` service. Its commands are
 * the guide's (`follow`), its backups in `backup`, the folder they are run
 * from. The `db` service answers only once a command has started it and
 * waited for it, and on a machine that lost everything it has to be.
 */
class Installation {
  readonly data: string;
  readonly backup: string;
  readonly #port: number;
  readonly #database: { url: URL; name: string } | null;
  #child: ChildProcess | null = null;
  /** What the server started last has printed. */
  #output = "";
  /** The secret key it is started with; null where it keeps its own file. */
  key: string | null;
  /** The `db` service: not there, started and not answering yet, or answering. */
  #db: "none" | "starting" | "ready" = "ready";

  private constructor(data: string, backup: string, port: number, database: FreshDatabase | null) {
    this.data = data;
    this.backup = backup;
    this.#port = port;
    const url = database === null ? null : new URL(database.url);
    this.#database = url === null ? null : { url, name: url.pathname.slice(1) };
    this.key = database === null ? null : newKey();
  }

  /** An empty installation that keeps its data in the folder `name`, and its backups beside it. */
  static async at(name: string, database: FreshDatabase | null = null): Promise<Installation> {
    const backup = join(root, "backup", database === null ? "embedded" : "postgres");
    await mkdir(backup, { recursive: true });
    return new Installation(join(root, name, "data"), backup, await freePort(), database);
  }

  /** Where the server listens, which is also the address people open. */
  get #origin(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  #spawn(settings: Record<string, string> = {}): ChildProcess {
    if (this.#child !== null) throw new Error("The server runs already.");
    this.#output = "";
    const child = spawn(process.execPath, [MAIN], {
      env: {
        ...OUTSIDE,
        NOVI_LOG_LEVEL: "info",
        NOVI_HOST: "127.0.0.1",
        NOVI_PORT: String(this.#port),
        NOVI_SITE_URL: this.#origin,
        NOVI_DATA_DIR: this.data,
        NOVI_STOP_NOT_READY_SECONDS: "0",
        NOVI_SYNC_LOOPBACK_HTTP: new URL(service.origin).host,
        ...(this.#database === null ? {} : { NOVI_DATABASE_URL: this.#database.url.toString() }),
        ...(this.key === null ? {} : { NOVI_SECRET_KEY: this.key }),
        ...settings,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    servers.add(child);
    this.#child = child;
    const read = (chunk: Buffer) => {
      this.#output += chunk.toString();
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("exit", () => {
      servers.delete(child);
      if (this.#child === child) this.#child = null;
    });
    return child;
  }

  /** Starts the server, with `settings` beside its own, and waits until it listens. */
  async start(settings: Record<string, string> = {}): Promise<void> {
    const child = this.#spawn(settings);
    await until("Starting", async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`The server ended as it started:\n${this.#output}`);
      }
      return this.#output.includes("Novi is listening on") || null;
    });
  }

  /** Starts a server that is to refuse; answers the line saying why. */
  async refusal(): Promise<string> {
    const child = this.#spawn();
    // One that starts after all never ends by itself.
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    expect(code, this.#output).toBe(1);
    return this.logged("error").join("\n");
  }

  /** Stops the server, if it runs, as `docker stop` does. */
  async stop(): Promise<void> {
    const child = this.#child;
    if (child === null) return;
    const ended = new Promise((resolve) => child.on("exit", resolve));
    child.kill("SIGTERM");
    await ended;
  }

  /** The messages the server started last logged at `level`. */
  logged(level: string): string[] {
    return this.#output
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Logged)
      .filter((line) => line.level === level)
      .map((line) => line.msg);
  }

  /** Everything the server started last printed. */
  get output(): string {
    return this.#output;
  }

  #client(): TestClient {
    const request = (path: string, init: RequestInit) => fetch(`${this.#origin}${path}`, init);
    return new TestClient({ app: { request } } as unknown as Pick<NoviApp, "app">, {
      origin: this.#origin,
    });
  }

  /** Makes its first administrator, through the link it printed. */
  async setUp(): Promise<TestClient> {
    const token = /setup#token=([A-Za-z0-9_-]+)/.exec(this.#output)?.[1];
    if (token === undefined) throw new Error(`No setup link was printed:\n${this.#output}`);
    const client = this.#client();
    await client.ok(authRoutes.setup, { body: { token, ...PERSON } });
    return client;
  }

  async signIn(): Promise<TestClient> {
    const client = this.#client();
    await client.ok(authRoutes.signIn, {
      body: { email: PERSON.email, password: PERSON.password },
    });
    return client;
  }

  /** Sends the first part of an upload, whose body is no JSON. */
  async sendPart(client: TestClient, id: string, text: string): Promise<void> {
    const response = await fetch(`${this.#origin}/api/v1/uploads/${id}/parts/0`, {
      method: "PUT",
      headers: {
        origin: this.#origin,
        "x-novi-request": "1",
        "content-type": "application/octet-stream",
        cookie: client.cookie ?? "",
      },
      body: text,
    });
    if (!response.ok) throw new Error(`The part was refused: ${await response.text()}`);
  }

  /** Loses the machine: the server, its folder, and its database's content. */
  async lose(): Promise<void> {
    await this.stop();
    await rm(this.data, { recursive: true, force: true });
    if (this.#database !== null) {
      await this.#postgres("dropdb", ["-U", "novi", "--force", "novi"]);
      this.#db = "none";
    }
  }

  /** Starts the `db` service, which makes its database in a new volume, and waits for it if told to. */
  async #startDatabase(wait: boolean): Promise<void> {
    if (this.#database === null) throw new Error("No PostgreSQL.");
    if (this.#db === "none") {
      this.#db = "ready";
      await this.#postgres("createdb", ["-U", "novi", "novi"]);
      this.#db = "starting";
    }
    if (wait) this.#db = "ready";
  }

  /**
   * Makes the reports it holds due an hour ago, as they are for a server
   * that starts on a backup an hour after it was made.
   */
  async makeReportsDue(): Promise<void> {
    await this.stop();
    const due = "update subscriptions set next_at = now() - interval '1 hour'";
    if (this.#database !== null) {
      const session = await testSession(this.#database.url.toString());
      await session.query(due);
      await session.end();
      return;
    }
    const database = await openEmbeddedDatabase(join(this.data, "db"));
    await database.db.execute(sql.raw(due));
    await database.close();
  }

  /**
   * Runs the commands of a section of the guide, in order: every one, or
   * where it has some for each kind of installation, those for this kind.
   */
  async follow(heading: string): Promise<void> {
    const all = guideCommands(heading);
    const ours = all.filter((each) => each.includes(COMPOSE) === (this.#database !== null));
    for (const command of ours.length > 0 ? ours : all) {
      try {
        await this.#command(command);
      } catch (error) {
        throw new Error(`Following the guide's "${heading}", at: ${command}`, { cause: error });
      }
    }
  }

  async #command(line: string): Promise<void> {
    // Settings before a command are the shell's, for that command.
    const shell: Record<string, string> = {};
    let command = line;
    for (let given = GIVEN.exec(command); given !== null; given = GIVEN.exec(command)) {
      shell[given[1] ?? ""] = given[2] ?? "";
      command = command.slice(given[0].length);
    }
    const compose = command.startsWith(COMPOSE);
    if (!compose && !command.startsWith("docker ")) throw new Error("Not a command of Docker's.");
    if (!compose && Object.keys(shell).length > 0) {
      throw new Error("Docker hands a container nothing of the shell's.");
    }
    const [verb = "", ...rest] = command
      .slice(compose ? COMPOSE.length : "docker ".length)
      .replaceAll('"', "")
      .split(/\s+/);
    switch (verb) {
      case "stop":
        return this.stop();
      case "start":
        return this.start();
      case "rm":
        return this.stop();
      case "volume":
        if (rest[0] !== "rm") break;
        return rm(this.data, { recursive: true, force: true });
      case "up": {
        const [service, ...others] = rest.filter((word) => !word.startsWith("-"));
        if (!compose || others.length > 0 || (service ?? "db") !== "db") break;
        // The server waits for the database by itself (`depends_on`).
        await this.#startDatabase(rest.includes("--wait") || service === undefined);
        if (service !== undefined) return;
        // A container whose settings are others is made anew.
        await this.stop();
        return this.start(handedOn(shell));
      }
      case "run": {
        if (rest.includes("--entrypoint")) return this.#inImage(rest, compose);
        const given = rest.filter((_, index) => rest[index - 1] === "-e");
        return this.start(Object.fromEntries(given.map((each) => each.split("=", 2))));
      }
      case "exec": {
        const [flag, container, program = "", ...args] = rest;
        if (flag !== "-T" || container !== "db") break;
        if (this.#db !== "ready") throw new Error(`The db service is not answering: ${this.#db}.`);
        return this.#postgres(program, args);
      }
    }
    throw new Error("A command this test does not know: teach it what the command does.");
  }

  /** A program of the image's, run on its volume and the folder mounted at `/backup`. */
  async #inImage(words: readonly string[], compose: boolean): Promise<void> {
    const program = words[words.indexOf("--entrypoint") + 1] ?? "";
    expect(program).toBe("tar");
    const mounts = [
      ...(compose ? [`${KEPT.volume}:${KEPT.folder}`] : []),
      ...words.filter((_, index) => words[index - 1] === "-v"),
    ].map((mount) => mount.split(":"));
    /** What a path in the container is here: in a folder mounted there, or in none, and so not kept. */
    const here = (path: string) => {
      for (const [from, to = ""] of mounts) {
        const kept = from === "$PWD" ? this.backup : this.data;
        if (path === to || path.startsWith(`${to}/`)) return kept + path.slice(to.length);
      }
      throw new Error(`Nothing is mounted at ${path}, so nothing there is kept.`);
    };
    const args = words
      .slice(words.lastIndexOf("novi") + 1)
      .map((word) => (word.startsWith("/") ? here(word) : word));
    // Docker makes a volume that is not there.
    await mkdir(this.data, { recursive: true, mode: 0o700 });
    // macOS's tar would otherwise add files of its own for extended attributes.
    await run(program, args, { env: { COPYFILE_DISABLE: "1" } });
  }

  /** A program of PostgreSQL's in the `db` container, on this installation's database and user. */
  async #postgres(program: string, words: readonly string[]): Promise<void> {
    if (this.#database === null || POSTGRES_PROGRAMS === null) throw new Error("No PostgreSQL.");
    const { url, name } = this.#database;
    if (!["pg_dump", "pg_restore", "dropdb", "createdb"].includes(program)) {
      throw new Error("A program this test does not know: teach it what the program does.");
    }
    const redirect = words.findIndex((word) => word === ">" || word === "<");
    const file = redirect < 0 ? undefined : join(this.backup, words[redirect + 1] ?? "");
    const user = decodeURIComponent(url.username);
    const args = (redirect < 0 ? words : words.slice(0, redirect)).map((word, index, all) =>
      word !== "novi" ? word : all[index - 1] === "-U" ? user : name,
    );
    // Whatever the guide says, a database that is not this test's is not touched.
    expect(args).toContain(name);
    await run(join(POSTGRES_PROGRAMS, program), args, {
      env: {
        PGHOST: url.hostname,
        PGPORT: url.port || "5432",
        PGPASSWORD: decodeURIComponent(url.password),
      },
      ...(words[redirect] === "<" ? { from: file } : { to: file }),
    });
  }
}

/** What an installation holds, by the names people gave it. */
interface Filled {
  dashboard: string;
  /** Each question's id, and the card showing it. */
  questions: Record<string, { id: string; card: string }>;
  /** Each data source's id. */
  sources: Record<string, string>;
}

/** Whether there is a server a data source with a password can be on. */
const WAREHOUSE = hasPostgres;

/**
 * Fills a new installation with one of each thing a backup must keep: a
 * person, saved questions and a dashboard of them, an uploaded table, a
 * synced source with its token, a report of the dashboard sent by email,
 * and, where there is a PostgreSQL server, a data source with a stored
 * password.
 */
async function fill(on: Installation): Promise<Filled> {
  const admin = await on.setUp();
  const { datasources } = await admin.ok(datasourceRoutes.list, {});
  const sources: Record<string, string> = {};
  for (const { id, name } of datasources) sources[name] = id;

  const csv = "city,fare\nOslo,46\nPorto,24\n";
  const { id: file } = await admin.ok(uploadRoutes.begin, {
    body: { fileName: "cities.csv", size: Buffer.byteLength(csv) },
  });
  const params = { id: file };
  await on.sendPart(admin, file, csv);
  await admin.ok(uploadRoutes.finish, { params });
  const { token } = await admin.ok(uploadRoutes.preview, { params, body: {} });
  await admin.ok(uploadRoutes.confirm, { params, body: { name: "Cities", token } });
  const cities = await until("Reading the file", async () => {
    const { stage, error, table } = await admin.ok(uploadRoutes.status, { params });
    if (stage === "failed") throw new Error(`The file was not read: ${error}`);
    return table;
  });
  sources.Uploads = cities.source;

  const boards = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Boards",
      engine: "azure-devops-boards",
      settings: {
        where: "server",
        serverUrl: `${service.origin}/tfs/DefaultCollection`,
        projects: "all",
        signIn: "pat",
        token: service.token,
      },
      profiling: false,
      access: "query",
    },
  });
  sources.Boards = boards.id;

  if (WAREHOUSE) {
    const database = await freshDatabase();
    databases.push(database);
    const session = await testSession(database.url);
    await session.query("create table stock (item text not null, quantity integer not null)");
    await session.query("insert into stock values ('Lamp', 5), ('Chair', 7)");
    await session.end();
    const url = new URL(database.url);
    const warehouse = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Warehouse",
        engine: "postgres",
        settings: {
          host: url.hostname,
          port: Number(url.port || "5432"),
          database: url.pathname.slice(1),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          tls: "disable",
        },
        profiling: false,
        access: "query",
      },
    });
    sources.Warehouse = warehouse.id;
  }

  const questions: Filled["questions"] = {};
  const ask = async (name: string, source: string | undefined, table: string, value: Expr) => {
    if (source === undefined) throw new Error(`There is no data source for ${name}.`);
    const found = await until(`Reading the tables for ${name}`, async () => {
      const { sync } = await admin.ok(datasourceRoutes.get, { params: { id: source } });
      if (sync.lastError !== null) throw new Error(`${name}: ${sync.lastError}`);
      if (sync.status !== "ok") return null;
      return (await listedTables(admin, source)).find((each) => each.name === table) ?? null;
    });
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          type: "structured",
          version: 1,
          datasourceId: source,
          source: { type: "table", schema: found.schema, table },
          stages: [{ aggregations: [{ name: "value", expr: value }] }],
        },
      },
    });
    questions[name] = { id, card: newId() };
  };
  await ask("Orders", sources["Sample data"], "orders", call("count", []));
  await ask("Fares", cities.source, cities.name, call("sum", [col("fare")]));
  await ask("Work items", boards.id, "work_items", call("count", []));
  if (WAREHOUSE) await ask("Stock", sources.Warehouse, "stock", call("sum", [col("quantity")]));

  const dashboard = await admin.ok(dashboardRoutes.create, {
    body: { name: "Overview", collectionId: ROOT_COLLECTION_ID },
  });
  await admin.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      revision: dashboard.revision,
      name: "Overview",
      description: null,
      parameters: [],
      tabs: [],
      cards: Object.values(questions).map(({ id, card }, index) => ({
        id: card,
        tabId: null,
        kind: "question" as const,
        questionId: id,
        x: index * 4,
        y: 0,
        w: 4,
        h: 4,
        wiring: [],
      })),
    },
  });
  await admin.ok(subscriptionRoutes.test, {
    body: {
      id: "smtp",
      revision: 0,
      value: { host: "127.0.0.1", port: relay.port, security: "plain", from: "novi@example.com" },
    },
  });
  await admin.ok(
    subscriptionRoutes.save,
    await confirmed(admin, null, {
      version: 1,
      item: { kind: "dashboard", id: dashboard.id },
      channel: "smtp",
      people: [(await admin.me()).user.id],
      groups: [],
      parameters: {},
      tabId: null,
      csv: false,
      // Days away, so that the only one due is the one the test makes due.
      schedule: {
        frequency: "weekly",
        hour: 12,
        minute: 0,
        days: [(new Date().getUTCDay() + 3) % 7],
      },
    }),
  );
  return { dashboard: dashboard.id, questions, sources };
}

/**
 * Restores by the guide's `heading`, and checks that the report due in the
 * backup is given up without the relay hearing of it, then or once the
 * server is opened as the guide says.
 */
async function restoreSendingNothing(on: Installation, heading: string): Promise<void> {
  await on.stop();
  const before = relay.connections;
  await on.follow(heading);
  const refused = await until("Giving the report up", async () => {
    if (relay.connections > before) throw new Error("The restored server reached the relay.");
    return on.logged("warn").includes("A report could not be delivered.") || null;
  });
  expect(refused).toBe(true);
  // An administrator can sign in, to go through what came back.
  await on.signIn();
  await on.follow("Opening a restored server");
  // Long enough for it to look for reports that are due again.
  await new Promise((resolve) => setTimeout(resolve, 35_000));
  expect(relay.connections).toBe(before);
}

/** What the dashboard's cards show, by question: its one number, or the error's words. */
async function shown(client: TestClient, made: Filled): Promise<Record<string, number | string>> {
  const events = await runEvents(client, runRoutes.dashboard, {
    params: { id: made.dashboard },
    body: { cardIds: Object.values(made.questions).map(({ card }) => card), fresh: true },
  });
  const out: Record<string, number | string> = {};
  for (const [name, { card }] of Object.entries(made.questions)) {
    for (const event of events) {
      if (event.type === "result" && event.key === card) {
        out[name] = Number(resultRows(event.result)[0]?.value);
      } else if (event.type === "error" && event.key === card) {
        out[name] = event.error.message;
      }
    }
  }
  return out;
}

/** Checks that every question is answered with a number, and those known beforehand with theirs. */
function expectAnswered(before: Record<string, number | string>): void {
  expect(before).toMatchObject({ Fares: 70, ...(WAREHOUSE ? { Stock: 12 } : {}) });
  expect(before.Orders).toBeGreaterThan(0);
  expect(before["Work items"]).toBeGreaterThan(0);
}

/** The data sources that keep a password or a token. */
const SECRET = ["Boards", ...(WAREHOUSE ? ["Warehouse"] : [])];

/** Checks that a restored server holds what `made` says, answering `before`. */
async function expectWhole(on: Installation, made: Filled, before: Record<string, unknown>) {
  const client = await on.signIn();
  expect(await shown(client, made)).toEqual(before);
  const fares = made.questions.Fares?.id ?? "";
  const alone = await runResult(client, runRoutes.question, {
    params: { id: fares },
    body: { fresh: true },
  });
  expect(resultRows(alone).map(({ value }) => Number(value))).toEqual([70]);
  for (const name of SECRET) {
    await client.ok(datasourceRoutes.testSaved, { params: { id: made.sources[name] ?? "" } });
  }
  expect(on.logged("warn").filter((line) => line.includes("secret key"))).toEqual([]);
  return client;
}

/**
 * Checks a server started with a key the secrets were not saved with: it
 * says so at the start, and what is lost is the secrets and nothing else.
 */
async function expectWithoutSecrets(
  on: Installation,
  made: Filled,
  before: Record<string, unknown>,
) {
  const [said, ...more] = on.logged("warn").filter((line) => line.includes("secret key"));
  expect(more).toEqual([]);
  expect(said).toContain("does not have the secret key some stored secrets were saved with");
  for (const name of SECRET) expect(said).toContain(name);
  expect(on.output).not.toContain(service.token);

  const client = await on.signIn();
  const now = await shown(client, made);
  expect(now).toMatchObject({ Orders: before.Orders, Fares: before.Fares });
  // Refused in words, not answered with a number.
  expect(now["Work items"]).toEqual(expect.any(String));
  if (WAREHOUSE) expect(now.Stock).toEqual(expect.any(String));
  for (const name of SECRET) {
    const refused = await client.fails(
      datasourceRoutes.testSaved,
      { params: { id: made.sources[name] ?? "" } },
      "internal",
    );
    expect(refused.message).toContain("Set NOVI_SECRET_KEY to the key it was saved with");
  }
}

/** Saves a question a backup made before does not have. */
async function saveLater(client: TestClient, made: Filled): Promise<string> {
  const { query } = await client.ok(questionRoutes.get, {
    params: { id: made.questions.Fares?.id ?? "" },
  });
  const { id } = await client.ok(questionRoutes.create, {
    body: { name: "After the backup", collectionId: ROOT_COLLECTION_ID, query },
  });
  return id;
}

describe("a backup of one server", () => {
  it("restores in place and elsewhere, and without its key says what is lost", async () => {
    const on = await Installation.at("one");
    await on.start();
    const made = await fill(on);
    const first = await on.signIn();
    const before = await shown(first, made);
    expectAnswered(before);

    await on.makeReportsDue();
    await on.follow("Backing up one server");
    // It goes on as it was, and what comes after the backup is not in it.
    const later = await saveLater(await expectWhole(on, made, before), made);

    await on.lose();
    await restoreSendingNothing(on, "Restoring one server");
    const restored = await expectWhole(on, made, before);
    await restored.fails(questionRoutes.get, { params: { id: later } }, "not-found");
    await on.lose();

    // In another folder, a data source on a file still names the first one.
    const other = await Installation.at("elsewhere");
    await other.follow("Restoring one server");
    await other.follow("Opening a restored server");
    const admin = await other.signIn();
    const sample = { id: made.sources["Sample data"] ?? "" };
    expect(await shown(admin, made)).toEqual({ ...before, Orders: expect.any(String) });
    const { settingsVersion } = await admin.ok(datasourceRoutes.get, { params: sample });
    await admin.ok(datasourceRoutes.update, {
      params: sample,
      body: {
        settings: { path: join(other.data, "files", "sample.sqlite") },
        settingsVersion,
      },
    });
    await expectWhole(other, made, before);

    // Without its key it does not start by itself, and says what starting without it costs.
    await other.stop();
    const keyFile = join(other.data, "secret.key");
    const key = (await readFile(keyFile, "utf8")).trim();
    await rm(keyFile);
    const why = await other.refusal();
    expect(why).toContain("holds a database but no secret key");
    expect(why).toContain("the passwords of data sources");
    other.key = newKey();
    await other.start();
    await expectWithoutSecrets(other, made, before);

    // The key found again, after the new one, is all it takes.
    await other.stop();
    other.key = `${other.key},${key}`;
    await other.start();
    await expectWhole(other, made, before);
    await other.stop();
  }, 600_000);
});

const canDump = POSTGRES_URL !== null && POSTGRES_PROGRAMS !== null;

describe.skipIf(!canDump)(
  `a backup with PostgreSQL${canDump ? "" : " (skipped: it needs a PostgreSQL server, and pg_dump and pg_restore)"}`,
  () => {
    it("restores with its key, and without its key or its files says what is lost", async () => {
      const database = await freshDatabase();
      databases.push(database);
      const on = await Installation.at("several", database);
      const { key } = on;
      await on.start();
      const made = await fill(on);
      const before = await shown(await on.signIn(), made);
      expectAnswered(before);

      await on.makeReportsDue();
      await on.follow("Backing up with PostgreSQL");
      const later = await saveLater(await expectWhole(on, made, before), made);

      // Over a database that is still there and has more in it.
      await restoreSendingNothing(on, "Restoring with PostgreSQL");
      const restored = await expectWhole(on, made, before);
      await restored.fails(questionRoutes.get, { params: { id: later } }, "not-found");

      // On a machine that has nothing, with another key.
      await on.lose();
      on.key = newKey();
      await on.follow("Restoring with PostgreSQL");
      await on.follow("Opening a restored server");
      await expectWithoutSecrets(on, made, before);
      await on.stop();
      on.key = `${on.key},${key}`;
      await on.start();
      await expectWhole(on, made, before);

      // The database alone: its copies and uploads are not there, and the service's can be made again.
      await on.stop();
      await rm(on.data, { recursive: true, force: true });
      await on.start();
      const client = await on.signIn();
      const now = await shown(client, made);
      expect(now.Fares).toContain("copy");
      expect(now["Work items"]).toContain("copy");
      if (WAREHOUSE) expect(now.Stock).toBe(before.Stock);
      await client.ok(datasourceRoutes.startCopyOver, {
        params: { id: made.sources.Boards ?? "" },
      });
      await until("Making the copy again", async () => {
        const again = await shown(client, made);
        return again["Work items"] === before["Work items"] || null;
      });
      expect((await shown(client, made)).Fares).toContain("copy");
      await on.stop();
    }, 600_000);
  },
);
