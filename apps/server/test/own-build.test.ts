import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@modelcontextprotocol/client";
import {
  authRoutes,
  call,
  col,
  DEFAULT_ADMISSION,
  datasourceRoutes,
  lit,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  runRoutes,
  type StructuredQuery,
  signInProviderRoutes,
  subscriptionRoutes,
  valueAt,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NoviApp } from "../src/app.ts";
import { builtinEngines } from "../src/engines.ts";
import { loadVisualizations } from "../src/subscriptions/visualizations.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { Browser } from "./support/browser.ts";
import { runResult } from "./support/sample-world.ts";
import { ORIGIN, TestClient } from "./support/server.ts";
import { clientOf } from "./support/sso.ts";
import { listedTables } from "./support/tables.ts";

/**
 * A build of Novi with one part of each kind of its own
 * (`support/own-build/`), written with nothing but what Novi's packages
 * export, started as whoever runs it would (`node main.ts`) and used over
 * HTTP: its engine answers a question that calls its functions, its synced
 * source is copied and read, its chart is drawn in a report its channel
 * delivers, its tools are listed and called over `/mcp`, and its provider
 * signs someone in.
 */

const BUILD = fileURLToPath(new URL("./support/own-build/", import.meta.url));
const DESK_KEY = "the desk's own key";
const PAGER_KEY = "the pager's own key";

const portOf = (server: Server) => (server.address() as AddressInfo).port;
const listening = (server: Server) =>
  new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

/** The pager gateway's stand-in: keeps each page it is sent. */
const pages: Record<string, string>[] = [];
const gateway = createServer((socket) => {
  let text = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    text += chunk.toString("utf8");
    if (!text.endsWith("\n")) return;
    pages.push(JSON.parse(text));
    socket.write("ok\n");
  });
});

/** The badge desk's stand-in: whoever comes to it shows the one badge it knows. */
const slips = new Map<string, string>();
const desk = createHttpServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://desk");
  if (pathname === "/show") {
    const slip = `slip-${slips.size + 1}`;
    slips.set(slip, searchParams.get("state") ?? "");
    const back = new URL(searchParams.get("back") ?? "");
    back.searchParams.set("state", searchParams.get("state") ?? "");
    back.searchParams.set("slip", slip);
    response.writeHead(302, { location: back.href }).end();
  } else if (pathname === "/badge" && request.headers["x-desk-key"] === DESK_KEY) {
    const badge = { number: "0042", name: "Bea Badge", email: "bea@example.com", checked: true };
    const state = slips.get(searchParams.get("slip") ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ...badge, state }));
  } else response.writeHead(pathname === "/open" ? 204 : 403).end();
});

/** The build's own process, as test clients reach it: requests for the site go to its port. */
let build: { process: ChildProcess; log: () => string; novi: Pick<NoviApp, "app"> };
let admin: TestClient;
let source: string;
let dataDir: string;
const agents: Client[] = [];

async function startBuild() {
  dataDir = await mkdtemp(join(tmpdir(), "novi-own-build-"));
  const probe = createServer();
  await listening(probe);
  const port = portOf(probe);
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [join(BUILD, "main.ts")], {
    env: {
      ...process.env,
      NOVI_DATABASE_URL: "",
      NOVI_DATA_DIR: dataDir,
      NOVI_HOST: "127.0.0.1",
      NOVI_LOG_LEVEL: "info",
      NOVI_PORT: String(port),
      NOVI_SIGN_IN_LOOPBACK_HTTP: "true",
      NOVI_SITE_URL: ORIGIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      log += chunk.toString("utf8");
    });
  }
  const request = (input: string | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input), ORIGIN);
    return fetch(`http://127.0.0.1:${port}${pathname}${search}`, { ...init, redirect: "manual" });
  };
  build = {
    process: child,
    log: () => log,
    novi: { app: { request } as unknown as NoviApp["app"] },
  };
  await vi.waitFor(
    () => {
      if (child.exitCode !== null) throw new Error(`The build ended: ${log}`);
      expect(log).toContain("Novi is listening");
    },
    { timeout: 60_000, interval: 100 },
  );
}

/** The crates sold in the North and the South, cubed sale by sale: the build's functions on its engine. */
const cratesByRegion = (): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: source,
  source: { type: "table", schema: null, table: "sales" },
  stages: [
    {
      filters: [call(">", [call("position", [col("region"), lit("th")]), lit(0)])],
      breakouts: [{ name: "region", expr: col("region") }],
      aggregations: [{ name: "crates", expr: call("sum", [call("cube", [col("crates")])]) }],
    },
  ],
});

beforeAll(async () => {
  await Promise.all([listening(gateway), listening(desk)]);
  await startBuild();
  const token = /#token=([\w-]+)/.exec(build.log())?.[1];
  if (token === undefined) throw new Error(`No setup link was logged: ${build.log()}`);
  admin = new TestClient(build.novi);
  await admin.ok(authRoutes.setup, {
    body: { token, email: "admin@example.com", name: "Ada Admin", password: "correct horse" },
  });
  const made = await admin.ok(datasourceRoutes.create, {
    body: { name: "Till", engine: "till", settings: {}, access: "none" },
  });
  source = made.id;
  // The server's own jobs read its tables, as they come due.
  await vi.waitFor(
    async () =>
      expect((await listedTables(admin, source)).map((table) => table.name)).toEqual(["sales"]),
    { timeout: 30_000, interval: 250 },
  );
}, 120_000);

afterAll(async () => {
  for (const agent of agents) await agent.close();
  if (build?.process.exitCode === null) {
    const ended = new Promise((resolve) => build.process.once("exit", resolve));
    build.process.kill("SIGTERM");
    const late = setTimeout(() => build.process.kill("SIGKILL"), 15_000);
    await ended;
    clearTimeout(late);
  }
  gateway.close();
  desk.closeAllConnections();
  desk.close();
  await rm(dataDir, { recursive: true, force: true });
}, 30_000);

describe("a build of Novi with parts of its own", () => {
  it("is written with what Novi's packages export, and nothing else of Novi's", async () => {
    const imports = new Set<string>();
    for (const file of await readdir(BUILD)) {
      if (!file.endsWith(".ts")) continue;
      const text = await readFile(join(BUILD, file), "utf8");
      for (const match of text.matchAll(/ from "([^"]+)"/g)) imports.add(match[1] ?? "");
    }
    const novi = [...imports].filter((name) => /^(@novi\/|\.)/.test(name));
    expect(novi.filter((name) => !/^(@novi\/[a-z]+|\.\/[a-z-]+\.ts)$/.test(name))).toEqual([]);
    expect(novi).toContain("@novi/server");
  });

  it("answers a question on its engine, with its functions", async () => {
    const { engines } = await admin.ok(datasourceRoutes.engines, {});
    expect(engines.map((engine) => engine.id)).toEqual([
      ...builtinEngines().map((engine) => engine.driver.id),
      "till",
      "ledger",
    ]);
    const { functions } = await admin.ok(datasourceRoutes.get, { params: { id: source } });
    expect(functions).toEqual(expect.arrayContaining(["cube", "position", "sum"]));
    const result = await runResult(admin, runRoutes.adHoc, { body: { query: cratesByRegion() } });
    const rows = Array.from({ length: result.rowCount }, (_, row) =>
      result.data.map((data) => valueAt(data, row)),
    );
    // The regions with "th" in their names; the North's two sales are of 2 crates and 1.
    expect(rows).toEqual([
      ["North", 9],
      ["South", 27],
    ]);
  });

  it("copies its synced source, and answers from the copy", async () => {
    const { id } = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Ledger",
        engine: "ledger",
        settings: { book: "2026", key: "the ledger's own key" },
        access: "none",
      },
    });
    const synced = async () => (await admin.ok(datasourceRoutes.get, { params: { id } })).copy;
    await vi.waitFor(async () => expect((await synced())?.lastRun?.outcome).toBe("published"), {
      timeout: 60_000,
      interval: 250,
    });
    const text = "SELECT account, amount FROM entries ORDER BY id";
    const result = await runResult(admin, runRoutes.adHoc, {
      body: {
        query: { type: "native", version: 1, language: "sql", datasourceId: id, text, tags: [] },
      },
    });
    expect(resultRows(result)).toEqual([
      { account: "Rent", amount: 1200 },
      { account: "Coffee", amount: 4.5 },
    ]);
  });

  it("draws its chart in a report its channel delivers", async () => {
    const question = await admin.ok(questionRoutes.create, {
      body: {
        name: "Crates by region",
        collectionId: ROOT_COLLECTION_ID,
        query: cratesByRegion(),
        visualization: { type: "dot-plot", settings: {} },
      },
    });
    const channels = await admin.ok(subscriptionRoutes.channels, {});
    expect(channels.map((channel) => channel.id)).toEqual(["email", "pager"]);
    const saved = await admin.ok(subscriptionRoutes.test, {
      body: {
        id: "pager",
        revision: 0,
        value: { host: "127.0.0.1", port: portOf(gateway), key: PAGER_KEY },
      },
    });
    // Tried before it is saved, and its secret never sent back.
    expect(pages).toEqual([
      { key: PAGER_KEY, to: "admin@example.com", text: "A test from Novi." },
    ]);
    expect(saved).toMatchObject({ ready: true, secrets: ["key"] });
    expect(JSON.stringify(saved)).not.toContain(PAGER_KEY);

    const { id } = await admin.ok(subscriptionRoutes.save, {
      body: {
        edit: null,
        spec: {
          version: 1,
          item: { kind: "question", id: question.id },
          channel: "pager",
          tabId: null,
          parameters: {},
          people: [(await admin.me()).user.id],
          groups: [],
          csv: false,
          schedule: { frequency: "hourly", minute: 5 },
        },
      },
    });
    await admin.ok(subscriptionRoutes.change, {
      params: { id },
      body: { action: "send", revision: 1 },
    });
    await vi.waitFor(() => expect(pages).toHaveLength(2), { timeout: 30_000, interval: 250 });
    const [, page] = pages;
    expect(page?.to).toBe("admin@example.com");
    // A picture: a chart the server did not know would have failed, and a table is no picture.
    expect(page?.text).toMatch(
      /^Crates by region\n[\s\S]*Crates by region: a picture of \d{4,} bytes\./,
    );
    expect(page?.stop).toMatch(/^http:\/\/novi\.test\/unsubscribe#[\w-]{43}$/);
    // What a channel is given is never logged.
    expect(build.log()).not.toContain(PAGER_KEY);
  });

  it("lists its tools over MCP and answers them, within what the token allows", async () => {
    await turnOnAgents(admin, { results: "rows" });
    const agentWith = async (...scopes: Parameters<typeof makeToken>[1]) => {
      const agent = await connect(build.novi, (await makeToken(admin, scopes)).secret);
      agents.push(agent);
      return agent;
    };
    const reader = await agentWith("content:read", "data:read");
    const { tools } = await reader.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["find_content", "who_am_i", "count_rows"]));
    expect(structured(await reader.callTool({ name: "who_am_i", arguments: {} }))).toMatchObject({
      data: { name: "Ada Admin" },
    });
    const counted = await reader.callTool({
      name: "count_rows",
      arguments: { datasourceId: source, table: "sales" },
    });
    expect(structured(counted)).toEqual({ data: { rows: 4 }, note: "Counted." });
    const refused = await reader.callTool({
      name: "count_rows",
      arguments: { datasourceId: source, table: "" },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("Name the table to count.");

    // A tool that reads data is not there for a token that may not.
    const outsider = await agentWith("content:read");
    const offered = (await outsider.listTools()).tools.map((tool) => tool.name);
    expect(offered).toContain("who_am_i");
    expect(offered).not.toContain("count_rows");
  });

  it("signs someone in through its provider", async () => {
    const { kinds } = await admin.ok(signInProviderRoutes.kinds, {});
    const kind = kinds.find((each) => each.type === "badge");
    if (kind === undefined) throw new Error("The badge desk is not offered.");
    const body = {
      type: kind.type,
      slug: kind.slug,
      name: "Front desk",
      admission: { ...DEFAULT_ADMISSION, newPeople: "anyone" as const },
    };
    // Its own checks refuse, in the words of its form.
    const refused = await admin.fails(
      signInProviderRoutes.create,
      { body: { ...body, settings: { desk: "nowhere", key: DESK_KEY } } },
      "invalid-request",
    );
    expect(refused.message).toBe("Enter the desk's address, starting https://.");
    const provider = await admin.ok(signInProviderRoutes.create, {
      body: {
        ...body,
        settings: { desk: `http://127.0.0.1:${portOf(desk)}`, key: DESK_KEY },
      },
    });
    expect(JSON.stringify(provider)).not.toContain(DESK_KEY);
    await admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: provider.id },
      body: { enabled: true },
    });
    const browser = new Browser(build.novi);
    const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
      params: { id: provider.id },
      body: {},
    });
    const end = await browser.follow(redirectUrl);
    expect(new URL(end.url).searchParams.get("failed")).toBeNull();
    const { user } = await clientOf(build.novi, browser).me();
    expect(user).toMatchObject({ name: "Bea Badge", email: "bea@example.com" });
    expect(build.log()).not.toContain(DESK_KEY);
  });

  it("serves its own web app", async () => {
    const page = await build.novi.app.request("/");
    expect(await page.text()).toContain("Novi, a build of one's own");
  });
});

describe("a module of visualizations", () => {
  it("is refused, saying why, unless its default export lists them", async () => {
    await expect(loadVisualizations(new URL(`file://${BUILD}functions.ts`))).rejects.toThrow(
      "its default export is not a list of visualizations",
    );
    const own = await loadVisualizations(new URL(`file://${BUILD}visualizations.ts`));
    expect(own.get("dot-plot")?.name).toBe("Dot plot");
  });
});

/**
 * The guide's code is code the tests run, word for word, or its examples
 * would drift from what they show. (Two sections are held by tests of their
 * own: "Adding a data source engine" by `packages/connectors`' `guide.test.ts`,
 * and "Adding a chart type" by the web app's.)
 */
describe("the guide to extending Novi", () => {
  it("takes its code from the files named over it", async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const guide = await readFile(`${root}docs/extending.md`, "utf8");
    const blocks = guide
      .split(/\n(?=## )/)
      .filter((section) => !/^## Adding a (chart type|data source engine)\n/.test(section))
      .flatMap((section) => [
        ...section.matchAll(/(?:<!-- held by (\S+) -->\n)?```tsx?\n([\s\S]*?)```/g),
      ]);
    expect(blocks.length).toBeGreaterThan(5);
    for (const [, path, code = ""] of blocks) {
      if (path === undefined) throw new Error(`No file is named over:\n${code}`);
      expect(await readFile(`${root}${path}`, "utf8"), path).toContain(code);
    }
  });
});
