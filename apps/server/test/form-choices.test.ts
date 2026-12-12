import { once } from "node:events";
import { createServer } from "node:http";
import { keepsServiceWords, postgresDriver, type SyncedKind } from "@novi/connectors";
import {
  DEFAULT_ADMISSION,
  datasourceRoutes,
  type FormSpec,
  NoviError,
  newId,
  signInProviderRoutes,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncedEngine } from "../src/engines.ts";
import { createOidcProvider } from "../src/identity/oidc/provider.ts";
import { createSignInRegistry } from "../src/identity/providers.ts";
import { freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

const secret = "private-form-value";
const exchanged = "private-role-token";
const markup = "<b>Sales</b>";
const form: FormSpec = {
  sections: [
    {
      controls: [
        { kind: "text", key: "address", label: "Address", required: true },
        { kind: "secret", key: "token", label: "Token", required: true },
        {
          kind: "listed",
          key: "book",
          label: "Book",
          list: "books",
          requires: ["address", "token"],
          multiple: false,
          required: true,
        },
      ],
    },
  ],
};
let requests = 0;
const service = createServer((req, res) => {
  requests++;
  if (req.url === "/stall") return;
  if (req.url === "/large") return res.end("x".repeat(1024 * 1024));
  res.end(markup);
});
const kind: SyncedKind = {
  id: "library",
  displayName: "Library",
  form,
  limits: { minIntervalMinutes: 10, defaultIntervalMinutes: 60 },
  scope: (config) => [String(config.address), String(config.book)],
  async listChoices(config, context, { signal, search, limit }) {
    context.heldSecret?.(exchanged);
    if (search === "echo")
      throw new NoviError("invalid-request", String(config.token), {
        details: { token: exchanged },
      });
    if (search === "many") return { choices: Array(limit + 1).fill("book"), more: 0 };
    if (search === "oversize") return { choices: ["a".repeat(1024 * 1024)], more: 0 };
    if (search === "empty") return { choices: [], more: 0 };
    const response = await context.fetch(String(config.address), { signal });
    return {
      choices: [
        response.text,
        config.token === secret ? "saved" : "replaced",
        String(config.token),
        exchanged,
        Buffer.from(`:${config.token}`).toString("base64"),
      ],
      more: 3,
    };
  },
  async connect() {
    throw new Error("Listing never opens a copy.");
  },
};
const owner = { kind: "datasource", engine: kind.id } as const;
const route = datasourceRoutes.choices;
let server: TestServer;
let admin: TestClient;
let member: TestClient;
let address: string;
let saved: { id: string; revision: number };

beforeAll(async () => {
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const bound = service.address();
  if (!bound || typeof bound === "string") throw new Error("No port");
  address = `http://127.0.0.1:${bound.port}`;
  const signIn = createSignInRegistry();
  signIn.register({
    ...createOidcProvider(),
    type: "library",
    form,
    normalize: async (_, settings) => settings,
    async listChoices(config, fetch) {
      if (config.token !== secret) throw new Error("No saved token");
      return { choices: [await (await fetch(String(config.address))).text(), secret], more: 0 };
    },
  });
  server = await createTestServer({
    signIn,
    engines: [syncedEngine(kind), { driver: postgresDriver(), dialect: postgres }],
    env: { NOVI_SYNC_LOOPBACK_HTTP: `127.0.0.1:${bound.port}`, NOVI_SIGN_IN_LOOPBACK_HTTP: "true" },
  });
  admin = await server.setupAdmin();
  member = await server.addUser(admin, { email: "reader@example.com", name: "Reader" });
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Books",
      engine: kind.id,
      access: "query",
      settings: { address, token: secret, book: "orders" },
    },
  });
  saved = { id: source.id, revision: source.settingsVersion };
});
afterAll(async () => {
  service.close();
  await server.stop();
});

const draft = (search = "") => ({
  owner: { ...owner, saved },
  settings: { address },
  list: "books",
  search,
});
describe("names a form offers", () => {
  it.each([
    ["visitor", false, 401],
    ["visitor", true, 401],
    ["reader", false, 403],
    ["reader", true, 403],
    ["admin", false, 200],
    ["admin", true, 200],
  ] as const)("%s, saved %s → %s", async (who, editing, status) => {
    const client = who === "admin" ? admin : who === "reader" ? member : server.client();
    const before = requests;
    const result = await client.call(route, {
      body: editing
        ? draft()
        : { ...draft(), owner, settings: { address, token: "fresh-credential" } },
    });
    expect(result.status).toBe(status);
    expect(requests - before).toBe(status === 200 ? 1 : 0);
    if (status === 200)
      expect(result.body).toEqual({ choices: [markup, editing ? "saved" : "replaced"], more: 3 });
  });
  it("holds a draft to its owner, form, and connection revision before reaching the service", async () => {
    const before = requests;
    await admin.fails(
      route,
      { body: { ...draft(), owner: { ...owner, saved: { ...saved, id: newId() } } } },
      "not-found",
    );
    await admin.fails(
      route,
      {
        body: {
          ...draft(),
          owner: { ...owner, saved: { ...saved, revision: saved.revision + 1 } },
        },
      },
      "conflict",
    );
    await admin.fails(
      route,
      { body: { ...draft(), owner: { ...owner, engine: "postgres", saved } } },
      "invalid-request",
    );
    for (const patch of [
      { list: "other" },
      { settings: { address, token: null } },
      { settings: { address, other: 1 } },
      { settings: { address, book: 123 } },
      { settings: {} },
    ]) {
      await admin.fails(route, { body: { ...draft(), ...patch } }, "invalid-request");
    }
    expect(requests).toBe(before);
    expect(
      await admin.ok(route, { body: { ...draft(), settings: { address, token: "replacement" } } }),
    ).toEqual({ choices: [markup, "replaced"], more: 3 });
  });
  it("offers no names when the secret is too short to remove from service text", async () => {
    const error = await admin.fails(
      route,
      { body: { ...draft(), settings: { address, token: "tiny" } } },
      "datasource-unavailable",
    );
    expect(JSON.stringify([error, server.logs.lines])).not.toContain("tiny");
  });
  it("applies the operator's loopback rule, even for a saved secret", async () => {
    const before = requests;
    await admin.fails(
      route,
      { body: { ...draft(), settings: { address: address.replace("127.0.0.1", "localhost") } } },
      "datasource-unavailable",
    );
    expect(requests).toBe(before);
  });
  it("bounds what arrives and what an owner returns, keeping secrets out of errors and logs", async () => {
    for (const search of ["echo", "many", "oversize", "large"]) {
      const error = await admin.fails(
        route,
        { body: { ...draft(search), settings: { address: `${address}/large` } } },
        "datasource-unavailable",
      );
      for (const text of [secret, exchanged])
        expect(JSON.stringify([error, server.logs.lines])).not.toContain(text);
    }
  });
  it("stops waiting for a service that never finishes", async () => {
    await admin.fails(
      route,
      { body: { ...draft(), settings: { address: `${address}/stall` } } },
      "datasource-unavailable",
    );
  }, 20_000);
  it.skipIf(!hasPostgres)(
    "lists a live database's schemas before the source is saved",
    async () => {
      const database = await freshDatabase();
      try {
        const url = new URL(database.url);
        const settings = {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          tls: "disable",
        };
        const body = {
          owner: { kind: "datasource" as const, engine: "postgres" },
          list: "schemas",
          search: "PubL",
          settings,
        };
        if (!keepsServiceWords([settings.password])) {
          await admin.fails(route, { body }, "datasource-unavailable");
        } else {
          expect(await admin.ok(route, { body })).toEqual({ choices: ["public"], more: 0 });
        }
      } finally {
        await database.drop();
      }
    },
  );
  it("lists through the provider's own fetch with its saved secret", async () => {
    const provider = await admin.ok(signInProviderRoutes.create, {
      body: {
        type: "library",
        name: "Library",
        slug: "library",
        settings: { address, token: secret, book: "sales" },
        admission: DEFAULT_ADMISSION,
        groupMappings: [],
        attributeMappings: [],
      },
    });
    const body = {
      ...draft(),
      owner: {
        kind: "provider" as const,
        type: "library",
        saved: { id: provider.id, revision: provider.revision },
      },
    };
    await member.fails(route, { body }, "forbidden");
    expect(await admin.ok(route, { body })).toEqual({ choices: [markup], more: 0 });
  });
  it("limits lists per administrator without using up connection tests", async () => {
    let status = 0;
    for (let i = 0; i <= 60; i++) {
      status = (await admin.call(route, { body: draft("empty") })).status;
      if (status !== 200) break;
    }
    expect(status).toBe(429);
    const test = { body: { engine: kind.id, settings: {} } };
    for (let i = 0; i < 60; i++) {
      await admin.fails(datasourceRoutes.test, test, "invalid-request");
    }
    await admin.fails(datasourceRoutes.testSaved, { params: { id: saved.id } }, "rate-limited");
  });
});
