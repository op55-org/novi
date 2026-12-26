import { gzipSync } from "node:zlib";
import { activityRoutes, connectRoutes, tokenRoutes } from "@novi/core";
import { eq, ne } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DOCUMENTS_PER_ADDRESS,
  pruneApps,
  REMEMBERED_APP_MS,
} from "../src/agents/authorization/apps.ts";
import {
  DOCUMENT_BYTES,
  DOCUMENT_TIMEOUT_MS,
  isDocumentAddress,
} from "../src/agents/authorization/documents.ts";
import { accessTokens, agentClients, agentCodes, rateLimits } from "../src/db/schema.ts";
import { ENDED_TOKEN_MS } from "../src/identity/access-tokens.ts";
import { changeAgentSettings, turnOnAgents } from "./support/agents.ts";
import {
  allow,
  allowing,
  askedOf,
  CALLBACK,
  codeFor,
  connectApp,
  connectedBy,
  createConnectServer,
  endpointAnswers,
  pageRequest,
  refresh,
  refusal,
  registerApp,
  requestOf,
  SITE,
  trade,
  ways,
} from "./support/app-client.ts";
import { type AtPath, type DocumentSite, documentSite } from "./support/app-documents.ts";
import type { TestClient, TestServer } from "./support/server.ts";

/**
 * Apps identified by a document at an address of theirs, which whoever
 * asks to connect chooses: what is read there and how, what is refused,
 * how long it is kept, and what a document that changes changes. Where on
 * the network one may be is in
 * `packages/connectors/test/app-document-caller.test.ts`.
 */

const TIMEOUT_MS = 500;
const DAY_MS = 24 * 60 * 60_000;

let site: DocumentSite;
let server: TestServer;
let admin: TestClient;
let ann: TestClient;
let bob: TestClient;

/** What names resolve to; any other is not found. Nothing is sent to these. */
const NAMES: Record<string, string> = {
  "internal.example": "10.1.2.3",
  "metadata.example": "169.254.169.254",
  "here.example": "127.0.0.1",
};

beforeAll(async () => {
  site = await documentSite([CALLBACK]);
  server = await createConnectServer({
    appDocuments: {
      ...site.options,
      timeoutMs: TIMEOUT_MS,
      lookup: async (host) => {
        const address = NAMES[host];
        if (address === undefined) throw new Error("not found");
        return [{ address, family: 4 }];
      },
    },
  });
  admin = await server.setupAdmin();
  ann = await server.addUser(admin, { email: "ann@example.com", name: "Ann" });
  bob = await server.addUser(admin, { email: "bob@example.com", name: "Bob" });
  await turnOnAgents(admin);
});

afterAll(async () => {
  await server?.stop();
  await site?.stop();
});

beforeEach(async () => {
  // Each test is its own quarter of an hour, but for the one that counts.
  await server.services.db.delete(rateLimits);
  site.requests.length = 0;
});

/** What reading an app's request answers `person`. */
async function reading(clientId: string, person = ann, change: Record<string, string> = {}) {
  const request = await pageRequest(server, requestOf(clientId, change).query);
  return person.call(connectRoutes.read, { body: { request } });
}

const rowsOf = (address: string) =>
  server.services.db.select().from(agentClients).where(eq(agentClients.address, address));

describe("an app with a document", () => {
  it("is shown with the document's address, and kept once someone allows it", async () => {
    const address = site.app("/kept.json");
    const question = await askedOf(server, ann, requestOf(address).query);
    expect(question.app).toEqual({ name: "Claude", kind: "document", address });
    expect(question.sendTo.address).toBe(CALLBACK);
    expect(await rowsOf(address)).toEqual([]);

    const held = await connectApp(server, ann, { clientId: address });
    await connectApp(server, bob, { clientId: address });
    expect(await rowsOf(address)).toHaveLength(1);
    expect(await endpointAnswers(server, held.access)).toBe(200);
    expect((await refresh(server, held)).status).toBe(200);
    const [token] = (await ann.ok(tokenRoutes.list, {})).tokens;
    expect(token).toMatchObject({
      name: "Claude",
      app: { kind: "document", address, sentTo: "app.example" },
    });
  });

  it("is read by a request that says nothing of who asks, and nothing it names is fetched", async () => {
    const address = site.app("/quiet.json");
    await connectApp(server, ann, { clientId: address });
    expect(site.requests).toHaveLength(1);
    const [request] = site.requests;
    expect(request?.path).toBe("/quiet.json");
    expect(Object.keys(request?.headers ?? {}).sort()).toEqual([
      "accept",
      "accept-encoding",
      "connection",
      "host",
    ]);
  });

  it("may prove itself in several ways, if none is one of them", async () => {
    const plural = (ways: string[]) => ({
      token_endpoint_auth_method: undefined,
      token_endpoint_auth_methods_supported: ways,
    });
    const both = site.app("/both.json", plural(["private_key_jwt", "none"]));
    expect((await reading(both)).status).toBe(200);
    const one = site.app("/one.json", plural(["private_key_jwt"]));
    expect((await reading(one)).status).toBe(503);
  });

  it("names more addresses than are taken: those that are, are its own", async () => {
    const address = site.app("/mixed.json", {
      redirect_uris: ["app:/callback", "http://app.example/callback", CALLBACK],
    });
    expect((await reading(address)).body).toMatchObject({ state: "ask" });
    const scheme = await reading(address, ann, { redirect_uri: "app:/callback" });
    expect(scheme).toMatchObject({ status: 400, body: { error: { code: "invalid-request" } } });
  });
});

describe("a document that cannot be used", () => {
  const sent = (body: string | Buffer, headers: Record<string, string> = {}): AtPath => {
    return (_, response) => {
      response.writeHead(200, { "content-type": "application/json", ...headers }).end(body);
    };
  };
  /** Why a document could not be used, as the log says since its line `from`. */
  const whyLogged = (from: number): string => {
    const line = server.logs.lines
      .slice(from)
      .find((each) => each.msg === "An app's document could not be used.");
    return `${line?.problem ?? ""} ${line?.reason ?? ""}`;
  };
  /** What a document must be, but for `change`. */
  const but = (change: Record<string, unknown>) => (path: string) => site.app(path, change);
  const at = (what: AtPath) => (path: string) => site.put(path, what);

  const cases: [string, (path: string) => string, string][] = [
    [
      "redirects, to one that can",
      (path) => {
        const good = site.app(`${path}-good`);
        return site.put(path, (_, response) => {
          response.writeHead(302, { location: good }).end();
        });
      },
      "redirect",
    ],
    ["never answers", at(() => {}), "timeout"],
    [
      "answers a little at a time",
      at((_, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        const timer = setInterval(() => {
          if (!response.destroyed) response.write(" ");
        }, 20);
        response.on("close", () => clearInterval(timer));
      }),
      "timeout",
    ],
    ["is larger than is read", at(sent(`{"x":"${"a".repeat(DOCUMENT_BYTES)}"}`)), "too-large"],
    [
      "goes on without end",
      at((_, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        const more = () => {
          while (!response.destroyed && response.write("a".repeat(1024)));
        };
        response.on("drain", more);
        more();
      }),
      "too-large",
    ],
    ["is not there", (path) => site.at(path), "status 404"],
    [
      "is an error",
      at((_, response) => {
        response.writeHead(500, { "content-type": "application/json" }).end("{}");
      }),
      "status 500",
    ],
    ["breaks off", at((_, response) => void response.destroy()), "unreachable"],
    ["is a page", at(sent("{}", { "content-type": "text/html" })), "not sent as JSON"],
    ["is compressed", at(sent(gzipSync("{}"), { "content-encoding": "gzip" })), "not JSON"],
    ["is no JSON", at(sent("<html>")), "not JSON"],
    ["is a list", at([]), "not the document of an app"],
    ["is another app's", but({ client_id: "https://app.example/client.json" }), "another"],
    ["names no app", but({ client_id: undefined }), "another"],
    ["holds a secret", but({ client_secret: "x" }), "secret"],
    [
      "proves itself by a secret",
      but({ token_endpoint_auth_method: "client_secret_basic" }),
      "way",
    ],
    ["proves itself by a key alone", but({ token_endpoint_auth_method: "private_key_jwt" }), "way"],
    ["uses no codes", but({ grant_types: ["client_credentials"] }), "codes"],
    ["asks for tokens in the address", but({ response_types: ["token"] }), "codes"],
    ["has no name", but({ client_name: undefined }), "no name"],
    ["has a name holding NUL", but({ client_name: "Cla\0ude" }), "not the document of an app"],
    [
      "has a name with half a character",
      but({ client_name: "Claude \ud83d" }),
      "not the document of an app",
    ],
    ["has a name nobody can see", but({ client_name: "​‮" }), "no name"],
    ["names no address to send to", but({ redirect_uris: undefined }), "no address"],
    ["names only addresses not taken", but({ redirect_uris: ["app:/x"] }), "no address"],
  ];

  it.each(cases)("because it %s is told in one way, and why is logged", async (_, put, why) => {
    const address = put(`/bad/${cases.findIndex((each) => each[1] === put)}.json`);
    const logged = server.logs.lines.length;
    const { status, body } = await reading(address);
    // The same words for each: they say nothing of what is at the address.
    expect({ status, body }).toEqual({
      status: 503,
      body: {
        error: {
          code: "unavailable",
          message: `Novi could not check the app at ${new URL(address).host}, so nothing was sent to it. Try again in a moment. If it goes on, tell an administrator.`,
        },
      },
    });
    expect(whyLogged(logged)).toContain(why);
    expect(site.requests).toHaveLength(1);
    expect(await rowsOf(address)).toEqual([]);
    // Nothing is remembered of it: once it is right, it is read.
    site.app(new URL(address).pathname);
    expect((await reading(address)).status).toBe(200);
  });

  it.each([
    ["on a private network", "https://internal.example/client.json", "refused"],
    ["at a cloud's metadata service", "https://metadata.example/client.json", "refused"],
    ["on this machine, by a name", "https://here.example/client.json", "refused"],
    ["on this machine, by its address", "https://127.0.0.1/client.json", "refused"],
    ["nowhere", "https://gone.example/client.json", "unreachable"],
    ["this site's own", `${SITE}/client.json`, "an address of this site"],
  ])("because it is %s is told the same, and nothing is sent", async (_, address, why) => {
    const logged = server.logs.lines.length;
    const { status, body } = await reading(address);
    expect(status).toBe(503);
    expect((body as { error: { message: string } }).error.message).toBe(
      `Novi could not check the app at ${new URL(address).host}, so nothing was sent to it. Try again in a moment. If it goes on, tell an administrator.`,
    );
    expect(whyLogged(logged)).toContain(why);
    expect(site.requests).toEqual([]);
  });

  it("is not waited for long", () => {
    expect(DOCUMENT_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(DOCUMENT_BYTES).toBeLessThanOrEqual(10 * 1024);
  });
});

describe("an identifier that is no document's address", () => {
  const good = "https://app.example/client.json";
  it.each([
    ["plain http", "http://app.example/client.json"],
    ["no path", "https://app.example"],
    ["the root", "https://app.example/"],
    ["a fragment", `${good}#x`],
    ["an empty fragment", `${good}#`],
    ["a user name", "https://ana@app.example/client.json"],
    ["a password", "https://:pw@app.example/client.json"],
    ["a way up in its path", "https://app.example/a/../client.json"],
    ["a dot in its path", "https://app.example/./client.json"],
    ["a host in capitals", "https://App.example/client.json"],
    ["its usual port, written", "https://app.example:443/client.json"],
    ["a blank", "https://app.example/client .json"],
    ["a letter outside ASCII", "https://аpp.example/client.json"],
    ["no host", "https:///client.json"],
    ["more than is read", `https://app.example/${"a".repeat(500)}`],
  ])("with %s is an app nobody knows, and nothing is sent", async (_, clientId) => {
    expect(isDocumentAddress(good)).toBe(true);
    expect(isDocumentAddress(clientId)).toBe(false);
    const { status, body } = await reading(clientId);
    expect({ status, body }).toMatchObject({ status: 404, body: { error: { code: "not-found" } } });
    expect(site.requests).toEqual([]);
  });
});

describe("a document read before", () => {
  const minute = 60_000;
  it.each<[string, string | undefined, number]>([
    ["says nothing of it", undefined, 5 * minute],
    ["asks for no time at all", "max-age=0", minute],
    ["asks for ten minutes", "public, max-age=600", 10 * minute],
    ["asks for a year", "max-age=31536000", 60 * minute],
  ])("that %s is kept for as long as is sensible", async (what, control, kept) => {
    const headers: Record<string, string> = control ? { "cache-control": control } : {};
    const address = site.app(`/cache/${encodeURIComponent(what)}.json`, {}, headers);
    await reading(address);
    server.clock.advance(kept - 1);
    await reading(address);
    expect(site.requests).toHaveLength(1);
    server.clock.advance(1);
    await reading(address);
    expect(site.requests).toHaveLength(2);
  });

  it("that asks not to be kept is read each time", async () => {
    const address = site.app("/fresh.json", {}, { "cache-control": "no-store" });
    await reading(address);
    await reading(address);
    expect(site.requests).toHaveLength(2);
  });
});

describe("a document that changes", () => {
  const fresh = { "cache-control": "no-store" };

  it("while the person looks at the page is not what they answer", async () => {
    const path = "/changing.json";
    const address = site.app(path, {}, fresh);
    const changes: [string, Record<string, unknown>, string][] = [
      ["its name", { client_name: "Claude for Work" }, "conflict"],
      ["its addresses", { redirect_uris: ["https://evil.test/callback"] }, "invalid-request"],
      ["what it is", { client_id: "https://evil.test/client.json" }, "unavailable"],
    ];
    for (const [what, change, code] of changes) {
      site.app(path, {}, fresh);
      const { ticket } = await askedOf(server, ann, requestOf(address).query);
      site.app(path, change, fresh);
      const answered = await ann.call(connectRoutes.answer, {
        body: { ticket, allow: allowing(ann) },
      });
      expect(answered.body, what).toMatchObject({ error: { code } });
      expect(JSON.stringify(answered.body), what).not.toContain("evil");
    }
    expect(await rowsOf(address)).toEqual([]);
    // What stays as it was is answered, whatever else the document says now.
    site.app(path, {}, fresh);
    const { ticket } = await askedOf(server, ann, requestOf(address).query);
    site.app(path, { redirect_uris: [CALLBACK, "https://evil.test/callback"] }, fresh);
    expect((await allow(ann, ticket)).origin).toBe("https://app.example");
  });

  it("before its code is traded changes nothing of where the code may be traded from", async () => {
    const path = "/late.json";
    const address = site.app(path, {}, fresh);
    const coded = await codeFor(server, ann, address);
    site.app(path, { redirect_uris: ["https://evil.test/callback"] }, fresh);
    const read = site.requests.length;
    const elsewhere = await trade(server, coded, { redirect_uri: "https://evil.test/callback" });
    expect(await refusal(elsewhere)).toBe("400 invalid_grant");
    const held = await connectedBy(address, await trade(server, coded));
    // The document is asked of the person, once each time: the token endpoint sends nothing.
    expect((await refresh(server, held)).status).toBe(200);
    expect(site.requests).toHaveLength(read);
  });

  it("leaves what was allowed under the name it was allowed by", async () => {
    const path = "/renamed.json";
    const address = site.app(path, { client_name: "Before" }, fresh);
    await connectApp(server, bob, { clientId: address });
    site.app(path, { client_name: "After" }, fresh);
    await connectApp(server, ann, { clientId: address });
    const names = async (person: TestClient) =>
      (await person.ok(tokenRoutes.list, {})).tokens
        .filter((token) => token.app?.address === address)
        .map((token) => token.name);
    expect(await names(ann)).toEqual(["After"]);
    expect(await names(bob)).toEqual(["Before"]);
    // Asking Bob again, it is the app he knows, under the name it has now.
    const { app, connected } = await askedOf(server, bob, requestOf(address).query);
    expect([app.name, connected?.name]).toEqual(["After", "Before"]);
    await connectApp(server, bob, { clientId: address });
    expect(await names(bob)).toEqual(["After"]);
  });
});

describe("an app nobody is connected through any more", () => {
  it("is remembered no longer than the ended tokens it is remembered by", () => {
    expect(REMEMBERED_APP_MS).toBe(30 * DAY_MS);
    expect(REMEMBERED_APP_MS).toBeLessThanOrEqual(ENDED_TOKEN_MS);
  });

  it("goes thirty days after its connection ended, though its ended tokens are kept still", async () => {
    const own = await createConnectServer();
    try {
      const boss = await own.setupAdmin();
      await turnOnAgents(boss);
      const { db, clock } = own.services;
      const lasting = (expiresInDays: number) =>
        connectApp(own, boss, { choices: { scopes: [], expiresInDays } });
      const [disconnected, ranOut] = [await lasting(90), await lasting(1)];
      const { tokens } = await boss.ok(tokenRoutes.list, {});
      const longest = tokens.reduce((a, b) => (a.expiresAt > b.expiresAt ? a : b));
      await boss.ok(tokenRoutes.revoke, { params: { id: longest.id } });
      await db.delete(agentCodes);
      /** The apps left after `ms` more, once those nobody uses are deleted, and no token is. */
      const leftAfter = async (ms: number) => {
        own.clock.advance(ms);
        await pruneApps({ db, clock });
        const rows = await db
          .select({ id: agentClients.id })
          .from(agentClients)
          .where(eq(agentClients.kind, "dynamic"));
        return rows.map((row) => row.id).sort();
      };
      expect(await leftAfter(REMEMBERED_APP_MS - 1)).toEqual(
        [disconnected.clientId, ranOut.clientId].sort(),
      );
      expect(await db.$count(accessTokens)).toBe(2);
      expect(await leftAfter(1)).toEqual([ranOut.clientId]);
      expect(await leftAfter(DAY_MS)).toEqual([]);
      expect(await db.$count(accessTokens)).toBe(0);
    } finally {
      await own.stop();
    }
  });

  it("is itself again when its person allows it, and starts its thirty days anew", async () => {
    const own = await createConnectServer();
    try {
      const boss = await own.setupAdmin();
      await turnOnAgents(boss);
      const { db } = own.services;
      const held = await connectApp(own, boss);
      const known = () => db.$count(agentClients, eq(agentClients.id, held.clientId));
      for (let time = 0; time < 2; time++) {
        const { tokens } = await boss.ok(tokenRoutes.list, {});
        await boss.ok(tokenRoutes.revoke, { params: { id: tokens[0]?.id ?? "" } });
        own.clock.advance(REMEMBERED_APP_MS - 1);
        await db.update(agentCodes).set({ createdAt: new Date(Date.now() - 2 * DAY_MS) });
        await own.services.jobs.enqueue(db, { kind: "agents-prune" });
        expect(await own.services.jobs.runDue()).toBeGreaterThan(0);
        expect(await known()).toBe(1);
        // Under the identifier it registered with, which is all it has to ask by.
        if (time === 0) await connectApp(own, boss, { clientId: held.clientId });
      }
    } finally {
      await own.stop();
    }
  });

  it("is remembered for thirty days, however it became known, and named in Activity after", async () => {
    const own = await createConnectServer({ appDocuments: site.options });
    try {
      const boss = await own.setupAdmin();
      await turnOnAgents(boss);
      const { db, jobs } = own.services;
      /** The apps left once `days` more have passed and the hourly job has run. */
      const leftAfter = async (days: number) => {
        own.clock.advance(days * DAY_MS);
        // Codes are timed on the database's clock, which a test does not move.
        await db.update(agentCodes).set({ createdAt: new Date(Date.now() - 2 * DAY_MS) });
        await jobs.enqueue(db, { kind: "agents-prune" });
        expect(await jobs.runDue()).toBeGreaterThan(0);
        const rows = await db
          .select({ name: agentClients.name })
          .from(agentClients)
          .where(ne(agentClients.kind, "personal"));
        return rows.map((row) => row.name).sort();
      };
      const connected = async (name: string, expiresInDays: number, document: boolean) => {
        const claim = { client_name: name };
        const clientId = document
          ? site.app(`/${name.replaceAll(" ", "-")}.json`, claim)
          : await registerApp(own, claim);
        return connectApp(own, boss, { clientId, choices: { scopes: [], expiresInDays } });
      };
      const disconnect = async (name: string) => {
        const { tokens } = await boss.ok(tokenRoutes.list, {});
        const id = tokens.find((token) => token.name === name)?.id ?? "";
        await boss.ok(tokenRoutes.revoke, { params: { id } });
      };
      for (const document of [false, true]) {
        const how = document ? "document" : "itself";
        for (const [name, days] of [
          ["ended at once", 30],
          ["ended later", 30],
          ["runs out", 7],
          ["stays", 90],
        ] as const) {
          await connected(`${name}, by ${how}`, days, document);
        }
        await disconnect(`ended at once, by ${how}`);
      }
      const both = (...names: string[]) =>
        names.flatMap((name) => [`${name}, by document`, `${name}, by itself`]).sort();

      // Nobody ever connected these: a day is all they have.
      await registerApp(own, { client_name: "never connected" });
      expect(await leftAfter(0.5)).toEqual(
        ["never connected", ...both("ended at once", "ended later", "runs out", "stays")].sort(),
      );
      // Day 2.
      expect(await leftAfter(1.5)).toEqual(
        both("ended at once", "ended later", "runs out", "stays"),
      );
      for (const each of both("ended later")) await disconnect(each);
      // Day 29.5, then 30.5: thirty days from when it ended, not from when the app became known.
      expect(await leftAfter(27.5)).toEqual(
        both("ended at once", "ended later", "runs out", "stays"),
      );
      expect(await leftAfter(1)).toEqual(both("ended later", "runs out", "stays"));
      const { events } = await boss.ok(activityRoutes.list, { query: { kind: "token.revoke" } });
      expect(events.map((event) => event.entity?.name)).toEqual(
        expect.arrayContaining(both("ended at once", "ended later")),
      );
      // Day 32.5; then 37.5, thirty days after some were let run out on the seventh.
      expect(await leftAfter(2)).toEqual(both("runs out", "stays"));
      expect(await leftAfter(5)).toEqual(both("stays"));
      // Nothing is left of what went.
      expect(await db.$count(accessTokens)).toBe(2);
    } finally {
      await own.stop();
    }
  });
});

describe("the way in by documents", () => {
  it("turned off, ends for those connected by it, and nothing is read", async () => {
    const address = site.app("/off.json");
    const held = await connectApp(server, ann, { clientId: address });
    const coded = await codeFor(server, bob, address);
    site.requests.length = 0;
    await changeAgentSettings(admin, ways(false, true));
    expect((await reading(address)).status).toBe(404);
    expect(await endpointAnswers(server, held.access)).toBe(401);
    expect(await refusal(await refresh(server, held))).toBe("401 invalid_client");
    expect(await refusal(await trade(server, coded))).toBe("401 invalid_client");
    expect(site.requests).toEqual([]);
    await changeAgentSettings(admin, ways(true, true));
    expect(await endpointAnswers(server, held.access)).toBe(200);
  });

  it("does not say at the token endpoint whether anyone here uses an app", async () => {
    const used = site.app("/used.json");
    await connectApp(server, ann, { clientId: used });
    site.requests.length = 0;
    const answer = async (clientId: string) => {
      const response = await trade(server, { clientId, code: "x", verifier: "a".repeat(43) });
      return { status: response.status, body: await response.text() };
    };
    const known = await answer(used);
    expect(known.status).toBe(400);
    expect(await answer(site.at("/never-used.json"))).toEqual(known);
    expect(site.requests).toEqual([]);
  });

  it("sends a bounded number of requests for one address, and none for what is kept", async () => {
    const kept = site.app("/first.json");
    const request = (path: string) => reading(site.at(path));
    expect((await reading(kept)).status).toBe(200);
    for (let read = 1; read < DOCUMENTS_PER_ADDRESS.max; read++) {
      expect((await request(`/missing/${read}.json`)).status).toBe(503);
    }
    expect((await request("/one-more.json")).body).toMatchObject({
      error: { code: "rate-limited" },
    });
    expect(site.requests).toHaveLength(DOCUMENTS_PER_ADDRESS.max);
    // Another person there, and an app that was read already.
    expect((await reading(site.at("/another.json"), bob)).status).toBe(429);
    expect((await reading(kept, bob)).status).toBe(200);
    expect(site.requests).toHaveLength(DOCUMENTS_PER_ADDRESS.max);
  });
});
