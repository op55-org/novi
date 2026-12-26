import { once } from "node:events";
import { createServer } from "node:http";
import { keepsServiceWords, postgresDriver, type SyncedKind } from "@novi/connectors";
import {
  AGENT_SCOPES,
  DEFAULT_ADMISSION,
  datasourceRoutes,
  type FormSpec,
  NoviError,
  newId,
  type RouteInput,
  signInProviderRoutes,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { syncedEngine } from "../src/engines.ts";
import { createOidcProvider } from "../src/identity/oidc/provider.ts";
import { createSignInRegistry } from "../src/identity/providers.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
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
  experimental: false,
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
let savedProvider: typeof saved;
let basic: string;
let full: string;

beforeAll(async () => {
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const bound = service.address();
  if (!bound || typeof bound === "string") throw new Error("No port");
  address = `http://127.0.0.1:${bound.port}`;
  const signIn = createSignInRegistry();
  for (const type of ["library", "other"])
    signIn.register({
      ...createOidcProvider(),
      type,
      form,
      normalize: async (_, settings) => ({ settings }),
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
  savedProvider = { id: provider.id, revision: provider.revision };
  await turnOnAgents(admin, { results: "rows" });
  basic = (await makeToken(admin, [])).secret;
  full = (await makeToken(admin, [...AGENT_SCOPES])).secret;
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
    ["visitor", () => server.client(), (): undefined => undefined, 401],
    ["reader", () => member, (): undefined => undefined, 403],
    ["administrator", () => admin, (): undefined => undefined, null],
    ["administrator’s token with no optional scopes", () => server.client(), () => basic, 401],
    ["administrator’s token with every scope", () => server.client(), () => full, 401],
  ] as const)("%s asking for names", async (_, client, bearer, refusal) => {
    const token = bearer();
    const options = token ? { headers: { authorization: `Bearer ${token}` } } : {};
    const provider = { kind: "provider", type: "library" } as const;
    const editing = { ...draft(), owner: { ...provider, saved: savedProvider } };
    const fresh = { ...draft(), owner, settings: { address, token: secret } };
    const missing = { id: newId(), revision: 1 };
    const cases: [string, RouteInput<typeof route>["body"], number][] = [
      ["unsaved data source", fresh, 200],
      ["unsaved provider", { ...fresh, owner: provider }, 200],
      ["saved data source", draft(), 200],
      ["saved provider", editing, 200],
      ["missing source", { ...draft(), owner: { ...owner, saved: missing } }, 404],
      ["missing provider", { ...editing, owner: { ...provider, saved: missing } }, 404],
      ["another engine", { ...draft(), owner: { ...owner, engine: "postgres", saved } }, 400],
      ["another provider type", { ...editing, owner: { ...editing.owner, type: "other" } }, 400],
      ["unknown source list", { ...draft(), list: "other" }, 400],
      ["unknown provider list", { ...editing, list: "other" }, 400],
      [
        "stale source",
        { ...draft(), owner: { ...owner, saved: { ...saved, revision: saved.revision + 1 } } },
        409,
      ],
      [
        "stale provider",
        {
          ...editing,
          owner: { ...provider, saved: { ...savedProvider, revision: savedProvider.revision + 1 } },
        },
        409,
      ],
    ];
    for (const [what, body, allowed] of cases) {
      const before = requests;
      const result = await client().call(route, { body }, options);
      const status = refusal ?? allowed;
      expect(result.status, what).toBe(status);
      expect(requests - before, what).toBe(status === 200 ? 1 : 0);
      if (status === 200)
        expect(result.body, what).toEqual(
          body.owner.kind === "provider"
            ? { choices: [markup], more: 0 }
            : { choices: [markup, "saved"], more: 3 },
        );
    }
  });
  it("checks a partial form before reaching the service and honours a replaced secret", async () => {
    const before = requests;
    for (const patch of [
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
    // Its time is up a hundred times sooner: 100 ms for the 10 s a list may take.
    const after = AbortSignal.timeout.bind(AbortSignal);
    const timed = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => after(ms / 100));
    onTestFinished(() => {
      timed.mockRestore();
    });
    await admin.fails(
      route,
      { body: { ...draft(), settings: { address: `${address}/stall` } } },
      "datasource-unavailable",
    );
    expect(timed).toHaveBeenCalledWith(10_000);
  });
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
