import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { duckdbDriver } from "@novi/connectors";
import {
  AGENT_SCOPES,
  authRoutes,
  call,
  col,
  DEFAULT_ADMISSION,
  datasourceRoutes,
  type ErrorBody,
  lit,
  meRoutes,
  type NativeQuery,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  runRoutes,
  type StructuredQuery,
  signInProviderRoutes,
  tokenRoutes,
  visitorRoutes,
} from "@novi/core";
import { duckdb } from "@novi/sql";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinTools } from "../src/agents/builtin.ts";
import { callTool } from "../src/agents/registry.ts";
import { readAgentSettings } from "../src/agents/settings.ts";
import { identities, users } from "../src/db/schema.ts";
import { verifyAccessToken } from "../src/identity/access-tokens.ts";
import {
  createSignInRegistry,
  type ExternalIdentity,
  passwordProvider,
} from "../src/identity/providers.ts";
import {
  connect,
  HERE,
  initializeMessage,
  makeToken,
  rawMcp,
  turnOnAgents,
} from "./support/agents.ts";
import { holding, textPlaces } from "./support/contract-text.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { clientOf, person, type SsoWorld, ssoWorld } from "./support/sso.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * The ways text comes in beside the routes an administrator calls
 * (`storable-routes.test.ts`): what agents send, what a sign-in provider
 * answers, what a data source holds, and what a visitor of a public link
 * sends (what a data source lists is in `sync-names.test.ts`). None ends as
 * a failure of the server, whatever text it brings; and text a data source
 * compares or runs is answered by the source.
 */

const MARK = "Zq7markedtext";
const NUL = `${MARK}\0`;
const HALF = `${MARK}\ud83d`;
const REFUSED =
  /^This holds a character that cannot be saved: .*Remove it, or type the text again\.$/;

const failuresOf = (server: TestServer) =>
  server.logs.lines.filter((line) => line.level === "error");

describe("what an agent sends", () => {
  let server: TestServer;
  let admin: TestClient;
  let token: { secret: string; id: string };

  beforeAll(async () => {
    server = await createTestServer();
    admin = await server.setupAdmin();
    await turnOnAgents(admin, { results: "rows" });
    token = await makeToken(admin, [...AGENT_SCOPES]);
  });
  afterAll(() => server?.stop());

  /** The places of the two tools that save nothing whose text goes to a data source. */
  const NOT_SAVED: Record<string, RegExp> = {
    check_query:
      /^query\.(text|stages\.0\.(joins\.0\.on|(custom|breakouts|aggregations)\.0\.expr|filters\.0|orderBy\.0\.by)\.value|tags\.0\.default(\.0|\.from|\.to)?)$/,
    run_query:
      /^(parameters\.any(\.0|\.from|\.to)?|query\.(text|stages\.0\.(joins\.0\.on|(custom|breakouts|aggregations)\.0\.expr|filters\.0|orderBy\.0\.by)\.value|tags\.0\.default(\.0|\.from|\.to)?))$/,
  };

  it("is refused by its path at every place every tool takes text at", async () => {
    const verified = await verifyAccessToken(server.services, token.secret, HERE);
    const invocation = verified?.subject.invocation;
    if (!verified || !invocation) throw new Error("The token was not verified.");
    const subject = { ...verified.subject, invocation };
    const settings = await readAgentSettings(server.services.db);
    const budget = { ...settings.tokenBudget, calls: 1_000_000, statements: 1_000_000 };
    const options = {
      settings: { ...settings, tokenBudget: budget, personBudget: budget },
      signal: new AbortController().signal,
      request: null,
    };
    const wrong: string[] = [];
    let places = 0;
    for (const tool of builtinTools()) {
      for (const place of textPlaces(tool.input)) {
        places += 1;
        const path = place.join(".");
        const exempt = NOT_SAVED[tool.name]?.test(path) === true;
        for (const text of [NUL, HALF]) {
          const input = holding(place, text);
          const outcome = await callTool(server.services, subject, tool.name, input, options);
          const answer = JSON.stringify(outcome);
          const refusal = outcome.ok ? null : outcome.refusal;
          const [problem] = refusal?.data?.problems ?? [];
          const refused = problem?.path === path && REFUSED.test(problem.message);
          const allowed = exempt && text === NUL;
          if (
            refused === allowed ||
            refusal?.error.code === "internal" ||
            (!allowed && refusal?.error.code !== "invalid-request") ||
            answer.includes(MARK)
          )
            wrong.push(`${tool.name} ${path} ${text === NUL ? "NUL" : "half"}: ${answer}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(places).toBeGreaterThan(300);
    expect(failuresOf(server)).toEqual([]);
    expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
  }, 120_000);

  it("is refused over the protocol in words the client reads", async () => {
    const client = await connect(server, token.secret);
    const result = await client.callTool({ name: "find_content", arguments: { words: NUL } });
    await client.close();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "invalid-request" },
      data: { problems: [{ path: "words", message: expect.stringMatching(REFUSED) }] },
    });
    expect(JSON.stringify(result)).not.toContain(MARK);
  });

  it("is not read at all where its bytes are not UTF-8", async () => {
    const message = JSON.stringify(initializeMessage()).replace('"raw"', '"caf\xe9"');
    const response = await server.app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token.secret}`,
      },
      body: Buffer.from(message, "latin1"),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
  });

  /** Sends what a 2025 client does first, naming itself; the endpoint's answer. */
  const introduced = (clientInfo: Record<string, unknown>) => {
    server.clock.advance(5_000);
    const message = initializeMessage();
    return rawMcp(server, {
      body: { ...message, params: { ...message.params, clientInfo } },
      headers: { authorization: `Bearer ${token.secret}` },
    });
  };
  const lastClient = async () => {
    const { tokens } = await admin.ok(tokenRoutes.list, {});
    return tokens.find((each) => each.id === token.id)?.lastClient;
  };

  it("is refused when it names itself with text that cannot be kept, never kept as other text", async () => {
    expect((await introduced({ name: "Desk agent", version: "1.0" })).status).toBe(200);
    expect(await lastClient()).toBe("Desk agent 1.0");
    const told = async (response: Response, at: string) => {
      expect(response.status, at).toBe(400);
      const body = (await response.json()) as { error: { code: number; message: string } };
      expect(body.error.code).toBe(-32600);
      expect(body.error.message).toContain("holds a character that cannot be saved");
      expect(body.error.message).toContain(`(${at})`);
      expect(JSON.stringify(body)).not.toContain(MARK);
    };
    for (const bad of [NUL, HALF]) {
      await told(await introduced({ name: bad, version: "2" }), "params.clientInfo.name");
      await told(await introduced({ name: "Other", version: bad }), "params.clientInfo.version");
      // A client of the newest revision says it with every message.
      const said = "io.modelcontextprotocol/clientInfo";
      const response = await rawMcp(server, {
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: { _meta: { [said]: { name: bad, version: "2" } } },
        },
        headers: {
          authorization: `Bearer ${token.secret}`,
          "mcp-protocol-version": "2026-07-28",
        },
      });
      await told(response, `params._meta.${said}.name`);
    }
    // The token keeps the name it had, and the log holds none of it.
    expect(await lastClient()).toBe("Desk agent 1.0");
    expect(failuresOf(server)).toEqual([]);
    expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
  });

  it("is refused in a few words, however long the place it names is", async () => {
    const key = "k".repeat(2_000);
    for (const clientInfo of [
      { name: { [key]: NUL }, version: "1" },
      { name: "Desk agent", version: { [key]: { [key]: HALF } } },
    ]) {
      const response = await introduced(clientInfo);
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: { code: number; message: string } };
      expect(error.code).toBe(-32600);
      const [, path = ""] = /\((params\.clientInfo\..*)\)$/s.exec(error.message) ?? [];
      const [shown = "", cut = ""] = path.split("… ");
      expect(shown).toMatch(/^params\.clientInfo\.(name|version)\.k+$/);
      expect(shown).toHaveLength(1_000);
      expect(cut).toMatch(/^\(cut, [\d,]+ characters in full\)$/);
      expect(error.message.length).toBeLessThan(1_300);
    }
  });

  it("is shown by a name cut between characters, when it can be kept", async () => {
    const [name, version] = [`${"n".repeat(79)}😀`, `${"1".repeat(29)}😀`];
    expect((await introduced({ name, version })).status).toBe(200);
    expect(await lastClient()).toBe(`${"n".repeat(79)} ${"1".repeat(29)}`);
  });
});

describe("what a sign-in provider answers", () => {
  let world: SsoWorld;
  beforeAll(async () => {
    world = await ssoWorld({
      admission: { newPeople: "anyone" },
      attributeMappings: [
        { claim: "region", attribute: "region" },
        { claim: "teams", attribute: "teams" },
      ],
    });
  }, 60_000);
  afterAll(() => world?.stop());

  const someone = (n: string, claims: Record<string, unknown> = {}) => ({
    email: `${n}@example.com`,
    email_verified: true,
    name: `Someone ${n}`,
    ...claims,
  });
  const people = async () => {
    const { db } = world.server.services;
    const [accounts] = await db.select({ n: sql<number>`count(*)::int` }).from(users);
    const [known] = await db.select({ n: sql<number>`count(*)::int` }).from(identities);
    return [accounts?.n, known?.n];
  };

  it("lets nobody in whose name to it cannot be kept", async () => {
    const before = await people();
    for (const [n, subject] of [NUL, HALF].entries()) {
      const { failed } = await world.signIn(person(subject, someone(`subject-${n}`)));
      expect(failed).toBe("invalid-response");
    }
    expect(await people()).toEqual(before);
    expect(failuresOf(world.server)).toEqual([]);
    expect(JSON.stringify(world.server.logs.lines)).not.toContain(MARK);
  });

  it("gives no attribute from a claim that cannot be kept, and the rest as they are", async () => {
    const attributesOf = async (n: string, claims: Record<string, unknown>) => {
      const { browser, failed } = await world.signIn(person(`sub-${n}`, someone(n, claims)));
      expect(failed).toBeNull();
      const { user } = await clientOf(world.server, browser).ok(meRoutes.get, {});
      return user;
    };
    const first = await attributesOf("one", { region: "EMEA\0", teams: ["a", "b\ud83d"] });
    expect(first.attributes).toEqual({});
    const second = await attributesOf("two", { region: "EMEA\0", teams: ["a", "b 😀"] });
    expect(second.attributes).toEqual({ teams: ["a", "b 😀"] });
    // A name that cannot be kept is none, not what is left of it: the account is named by its address.
    for (const [n, name] of [
      ["three", "Ann\0a Lee"],
      ["four", "Anna \ud83dLee"],
    ] as const)
      expect((await attributesOf(n, { name })).name).toBe(n);
    expect(failuresOf(world.server)).toEqual([]);
  });

  it("is not looked for by a name no provider can have", async () => {
    for (const slug of ["%00", "oidc%00", "%ED%A0%80"]) {
      const response = await world.server.app.request(
        `/auth/${slug}/callback?code=a&state=b`,
        { redirect: "manual" },
        { incoming: { socket: { remoteAddress: "198.51.100.30" } } },
      );
      expect(response.status, slug).toBe(303);
      const to = new URL(response.headers.get("location") ?? "", ORIGIN);
      expect(to.searchParams.get("failed"), slug).toBe("unavailable");
      // Nor what Novi publishes of itself there.
      const metadata = await world.server.app.request(`/auth/${slug}/metadata`);
      expect(metadata.status, slug).toBe(404);
    }
    expect(failuresOf(world.server)).toEqual([]);
    expect(JSON.stringify(world.server.logs.lines)).not.toContain("\\u0000");
  });
});

describe("who a provider that sends the browser nowhere says someone is", () => {
  /** Whom both kinds name next, whatever is typed or sent. */
  let said: ExternalIdentity;
  let server: TestServer;
  let admin: TestClient;
  const saved = new Map<string, { id: string; revision: number }>();
  const idOf = (type: "desk" | "door") => saved.get(type)?.id ?? "";

  beforeAll(async () => {
    const kind = {
      form: { sections: [] },
      identifies: [],
      verifiesAddresses: false,
      normalize: async () => ({ settings: {} }),
      check: async () => ({ ok: true as const }),
    };
    const signIn = createSignInRegistry();
    signIn.register(passwordProvider);
    signIn.register({
      ...kind,
      shape: "credentials",
      type: "desk",
      displayName: "Desk",
      nameLabel: "Name",
      refusalTakesMs: 1,
      async authenticate(_services, _provider, _typed, guess) {
        // No guess is left for them, which is noted for their account.
        expect(await guess.at(said.subject, 0)).toBeNull();
        return said;
      },
    });
    signIn.register({
      ...kind,
      shape: "per-request",
      type: "door",
      displayName: "Door",
      read: () => said,
    });
    server = await createTestServer({ signIn });
    admin = await server.setupAdmin();
    for (const type of ["desk", "door"]) {
      const { id } = await admin.ok(signInProviderRoutes.create, {
        body: {
          type,
          slug: type,
          name: type,
          settings: {},
          admission: { ...DEFAULT_ADMISSION, newPeople: "anyone" },
        },
      });
      saved.set(
        type,
        await admin.ok(signInProviderRoutes.setEnabled, {
          params: { id },
          body: { enabled: true },
        }),
      );
    }
  }, 60_000);
  afterAll(() => server?.stop());

  const from = (subject: string, name: string): ExternalIdentity => ({
    subject,
    email: "someone@example.com",
    emailVerified: null,
    name,
    claims: {},
  });
  const signInBoth = (visitor: TestClient) => [
    () =>
      visitor.call(authRoutes.signInThrough, {
        params: { id: idOf("desk") },
        body: { name: "someone", password: "their password" },
      }),
    () =>
      visitor.call(authRoutes.continueThrough, {
        params: { id: idOf("door") },
        body: { asked: true },
      }),
  ];

  it("lets nobody in by an id that cannot be kept, and a trial says the answer is malformed", async () => {
    const people = async () => server.services.db.select({ id: users.id }).from(users);
    const before = await people();
    for (const subject of [NUL, HALF]) {
      said = from(subject, "Someone");
      const visitor = server.client();
      for (const signIn of signInBoth(visitor)) {
        const { status, body } = await signIn();
        expect(status).toBe(503);
        expect(JSON.stringify(body)).not.toContain(MARK);
      }
      expect((await visitor.ok(authRoutes.status, {})).signedIn).toBe(false);
      for (const [type, { id, revision }] of saved) {
        const typed = type === "desk" ? { name: "someone", password: "their password" } : {};
        expect(
          await admin.ok(signInProviderRoutes.tryHere, {
            params: { id },
            body: { revision, ...typed },
          }),
        ).toEqual({
          status: "failed",
          failure: "invalid-response",
          problem: {
            name: "malformed",
            words: "The provider said someone's id is text Novi cannot keep.",
          },
        });
      }
    }
    expect(await people()).toEqual(before);
    expect(failuresOf(server)).toEqual([]);
    expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
  });

  it("names nobody by a name that cannot be kept", async () => {
    said = from("an id", "Ann\0a Lee");
    const [first] = signInBoth(server.client());
    const { status, body } = (await first?.()) ?? {};
    expect(status).toBe(200);
    expect(body).toMatchObject({ user: { name: "someone" } });
  });
});

describe("text a data source compares or runs", () => {
  let server: TestServer;
  let admin: TestClient;
  let source: string;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "novi-storable-"));
    const path = join(dir, "notes.duckdb");
    const instance = await DuckDBInstance.create(path);
    const connection = await instance.connect();
    await connection.run(
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, label TEXT, plain TEXT); INSERT INTO notes VALUES (1, 'a' || chr(0) || 'b', 'x'), (2, 'a', 'y'), (3, 'a', 'z')",
    );
    connection.closeSync();
    instance.closeSync();
    server = await createTestServer({ engines: [{ driver: duckdbDriver(), dialect: duckdb }] });
    admin = await server.setupAdmin();
    const made = await admin.ok(datasourceRoutes.create, {
      body: { name: "Notes", engine: "duckdb", settings: { path }, access: "query" },
    });
    source = made.id;
    await server.services.jobs.runDue();
  }, 60_000);
  afterAll(async () => {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const labelled = (value: string, table = "notes"): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId: source,
    source: { type: "table", schema: "main", table },
    stages: [
      {
        fields: [col("id"), col("label")],
        filters: [call("=", [col("label"), lit(value)])],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  });
  const written = (text: string, tags: NativeQuery["tags"] = []): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: source,
    text,
    tags,
  });
  const rowsOf = async (query: Query, parameters?: Record<string, string>) =>
    resultRows(
      await runResult(admin, runRoutes.adHoc, {
        body: { query, ...(parameters ? { parameters } : {}) },
      }),
    );

  it("reaches it whole as a filter's value, a variable's, and a search's", async () => {
    expect(await rowsOf(labelled("a\0b"))).toEqual([{ id: 1, label: "a\0b" }]);
    expect(await rowsOf(labelled("a"))).toHaveLength(2);
    const asked = written("SELECT id FROM notes WHERE label = {{label}}", [
      { name: "label", kind: "value", type: "text" },
    ]);
    expect(await rowsOf(asked, { label: "a\0b" })).toEqual([{ id: 1 }]);
    const [notes] = await tablesWithFields(admin, source);
    const label = notes?.fields.find((field) => field.name === "label")?.id ?? "";
    const found = await admin.ok(runRoutes.fieldValues, {
      params: { id: label },
      query: { search: "a\0" },
    });
    expect(found.values.map((each) => each.value)).toEqual(["a\0b"]);
  });

  it("is refused as a query that cannot be run where the engine would stop reading at it", async () => {
    for (const text of [
      "SELECT id FROM notes \0 WHERE id = 1",
      "SELECT 'a\0b' AS label",
      "SELECT 1 -- \0",
    ]) {
      const error = await runError(admin, runRoutes.adHoc, { body: { query: written(text) } });
      expect(error).toMatchObject({
        code: "invalid-query",
        message:
          "This query holds a character its data source cannot read: the hidden character U+0000. Remove it, or type the text again.",
      });
    }
    // The connection it was refused on serves the next.
    expect(await rowsOf(written("SELECT 1 AS n"))).toEqual([{ n: 1 }]);
  });

  it("is refused before it runs when it is half a character, or a name", async () => {
    for (const [query, path] of [
      [labelled("a\ud83d"), "body.query.stages.0.filters.0.args.1.value"],
      [labelled("a", "notes\0"), "body.query.source.table"],
      [written("SELECT '\ud83d'"), "body.query.text"],
    ] as const) {
      const error = await admin.fails(runRoutes.adHoc, { body: { query } }, "invalid-request");
      expect(error.details?.issues).toEqual([{ path, message: expect.stringMatching(REFUSED) }]);
    }
  });

  it("is refused in a question that is saved, which would keep it", async () => {
    for (const [query, path] of [
      [labelled("a\0b"), "body.query.stages.0.filters.0.args.1.value"],
      [written("SELECT 1 -- \0"), "body.query.text"],
    ] as const) {
      const error = await admin.fails(
        questionRoutes.create,
        { body: { name: "Kept", collectionId: ROOT_COLLECTION_ID, query } },
        "invalid-request",
      );
      expect(error.details?.issues).toEqual([{ path, message: expect.stringMatching(REFUSED) }]);
    }
  });

  it("is left out of a table's profile, which would list values it cannot save", async () => {
    const [notes] = await tablesWithFields(admin, source);
    const valuesOf = (name: string) =>
      notes?.fields.find((field) => field.name === name)?.fingerprint;
    expect(valuesOf("plain")).toMatchObject({ complete: true, values: ["x", "y", "z"] });
    expect(valuesOf("label")).toMatchObject({ complete: true, distinctCount: 2 });
    expect(valuesOf("label")?.values).toBeUndefined();
    expect(failuresOf(server)).toEqual([]);
  });

  it("is held to the rule where a visitor of a public link sends it, by the same paths", async () => {
    await sharing(admin);
    const { id } = await admin.ok(questionRoutes.create, {
      body: { name: "Notes", collectionId: ROOT_COLLECTION_ID, query: labelled("a") },
    });
    const link = await makeLink(admin, { kind: "question", id });
    const guest = server.client({ ip: "198.51.100.40" });
    const page = await guest.ok(visitorRoutes.page, {}, link.options);
    const card = { publicationId: page.publicationId, cardId: page.cards[0]?.id ?? "" };
    const wrong: string[] = [];
    for (const [name, route] of Object.entries(visitorRoutes)) {
      if (route.method === "GET") continue;
      for (const place of textPlaces(route.body)) {
        const path = `body.${place.join(".")}`;
        const exempt = /^body\.(parameters\..*|search)$/.test(path);
        for (const text of [NUL, HALF]) {
          const sent = { ...card, ...(holding(place, text) as object) };
          const { status, body } = await guest.call(route, { body: sent as never }, link.options);
          const issues = (body as Partial<ErrorBody>).error?.details?.issues;
          const [issue] = (Array.isArray(issues) ? issues : []) as { path: string }[];
          const allowed = exempt && text === NUL;
          if (
            status >= 500 ||
            (issue?.path === path) === allowed ||
            JSON.stringify(body).includes(MARK)
          )
            wrong.push(`${name} ${path} ${text === NUL ? "NUL" : "half"}: ${status}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(failuresOf(server)).toEqual([]);
  });
});

describe("a request's address", () => {
  it("is left out of the log when it holds such text, with the request's id to find it by", async () => {
    const server = await createTestServer();
    try {
      const response = await server.app.request(
        `/api/v1/no-such/${MARK}%00`,
        {},
        { incoming: { socket: { remoteAddress: "198.51.100.50" } } },
      );
      expect(response.status).toBe(404);
      const line = server.logs.lines.find((each) => each.msg === "request");
      expect(line).toMatchObject({
        status: 404,
        requestId: expect.any(String),
        path: "(not shown: it holds text that cannot be saved)",
      });
      expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
      const visitor = server.client();
      await visitor.call(authRoutes.signIn, { body: { email: "a@example.com", password: "b" } });
      expect(server.logs.lines.at(-1)).toMatchObject({ path: authRoutes.signIn.path });
    } finally {
      await server.stop();
    }
  });
});
