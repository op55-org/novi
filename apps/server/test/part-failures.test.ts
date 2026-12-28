import type { Driver } from "@novi/connectors";
import {
  authRoutes,
  DEFAULT_ADMISSION,
  datasourceRoutes,
  type FormValue,
  NoviError,
  signInProviderRoutes,
  subscriptionRoutes,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Channel, createChannelRegistry } from "../src/channels/registry.ts";
import { auditEvents, sendings } from "../src/db/schema.ts";
import {
  createSignInRegistry,
  type RedirectProvider,
  SignInError,
} from "../src/identity/providers.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { callPart } from "../src/services/parts.ts";
import { Browser } from "./support/browser.ts";
import { createFakeDriver, fakeState } from "./support/fake-driver.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { confirmed } from "./support/subscribing.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * What a channel, a sign-in provider, or a driver throws, whoever wrote it,
 * against a secret it was given: the secret reaches no answer, no log line, and no
 * row, in any form an error may quote it.
 */

const KEY = "the gateway's own key";
/** As a form's writer writes it, the apostrophe encoded too. */
const inForm = (value: string) => new URLSearchParams({ value }).toString();
const written = (value: string) => [
  value,
  Buffer.from(value).toString("base64"),
  inForm(value).slice("value=".length),
];

/** What the part throws next, given its key; nothing when null. */
let thrown: ((key: string) => Error) | null = null;
function fail(key: unknown): void {
  if (thrown !== null) throw thrown(String(key));
}
beforeEach(() => {
  thrown = null;
});

/** An error of Novi's kind that quotes the key in its words, and in its details and their names. */
const quoting = (key: string) =>
  new NoviError("unavailable", `The gateway did not take ${key}, sent as ${inForm(key)}.`, {
    details: {
      kind: `gateway ${key}`,
      sent: `Bearer ${Buffer.from(key).toString("base64")}`,
      fields: { [key]: "refused", list: [{ [inForm(key)]: 1 }] },
    },
    cause: new Error(key),
  });
/** Its words without the key. */
const QUOTED = "The gateway did not take [hidden], sent as value=[hidden].";
/** What a library throws when a header will not do. */
class HeaderError extends TypeError {}
const ordinary = (key: string) =>
  new HeaderError(`Invalid header: authorization ${key}`, { cause: new Error(key) });

/** Fails when `kept` holds the key, or another value of `values`, as it is or as it was sent. */
function holdsNoKey(kept: unknown, values: readonly string[] = []): void {
  const text = JSON.stringify(kept);
  for (const form of [KEY, ...values].flatMap(written)) expect(text).not.toContain(form);
}

const keyControl = { kind: "secret" as const, key: "key", label: "Key", required: true };

describe("a channel that throws what it was given", () => {
  /** The unsubscribe tokens it was handed. */
  const tokens: string[] = [];
  /** Whether it throws when it is closed, rather than when it sends. */
  let atClose = false;
  const wire: Channel = {
    id: "wire",
    name: "Wire",
    form: { sections: [{ controls: [keyControl] }] },
    resetOn: [],
    check: (value) => value,
    destination: (person) => person.address,
    async test(value) {
      fail(value.key);
    },
    open: (value) => ({
      async send(_target, { token }) {
        tokens.push(token);
        if (!atClose) fail(`${value.key} ${token}`);
      },
      close() {
        if (atClose) fail(`${value.key} ${tokens.at(-1)}`);
      },
    }),
  };
  let world: SampleWorld;
  let admin: TestClient;
  beforeAll(async () => {
    world = await buildSampleWorld({ channels: createChannelRegistry([wire]) });
    admin = world.clients.admin;
    await admin.ok(subscriptionRoutes.test, {
      body: { id: "wire", revision: 0, value: { key: KEY } },
    });
  });
  afterAll(() => world.stop());

  const retest = () =>
    admin.call(subscriptionRoutes.test, { body: { id: "wire", revision: 1, value: {} } });

  it("keeps the words of a test's refusal without the key", async () => {
    thrown = quoting;
    const { status, body } = await retest();
    expect(status).toBe(503);
    expect(body).toEqual({
      error: {
        code: "unavailable",
        message: QUOTED,
        details: {
          kind: "gateway [hidden]",
          sent: "Bearer [hidden]",
          fields: { "[hidden]": "refused", list: [{ "value=[hidden]": 1 }] },
        },
      },
    });
    holdsNoKey(world.server.logs.lines);
  });

  it("answers a test that throws anything else in Novi's words, and logs its class alone", async () => {
    thrown = ordinary;
    const { status, body } = await retest();
    expect(status).toBe(500);
    expect(body).toMatchObject({
      error: { code: "internal", message: expect.stringMatching(/^The test could not be sent\./) },
    });
    expect(world.server.logs.lines).toContainEqual(
      expect.objectContaining({ level: "warn", channel: "wire", thrown: "HeaderError" }),
    );
    holdsNoKey([body, world.server.logs.lines]);
  });

  it("logs Node's code for a package that cannot be loaded, and no code of another's", async () => {
    for (const code of ["ERR_MODULE_NOT_FOUND", `refused ${KEY}`]) {
      thrown = () => Object.assign(new RangeError("Cannot find it."), { code });
      expect((await retest()).status).toBe(500);
    }
    const logged = world.server.logs.lines.filter(({ thrown: name }) => name === "RangeError");
    expect(logged.map(({ code }) => code)).toEqual(["ERR_MODULE_NOT_FOUND", undefined]);
  });

  it.each([
    ["a refusal of Novi's kind", quoting, false, "The gateway did not take [hidden] [hidden]"],
    ["one as it is closed", quoting, true, "The gateway did not take [hidden] [hidden]"],
    ["anything else", ordinary, false, "Delivery failed."],
  ])(
    "keeps no key and no token in a delivery's problem: %s",
    async (_what, error, closing, problem) => {
      const { db, jobs } = world.server.services;
      const { id } = await admin.ok(
        subscriptionRoutes.save,
        await confirmed(admin, null, {
          version: 1,
          item: { kind: "question", id: world.ids.questions.byStatus },
          channel: "wire",
          tabId: null,
          parameters: {},
          people: [(await admin.me()).user.id],
          groups: [],
          csv: false,
          schedule: { frequency: "hourly", minute: 5 },
        }),
      );
      thrown = error;
      atClose = closing;
      tokens.length = 0;
      await admin.ok(subscriptionRoutes.change, {
        params: { id },
        body: { action: "send", revision: 1 },
      });
      await jobs.runDue();
      const kept = [
        await db.select().from(sendings),
        await db.select().from(auditEvents),
        await admin.ok(subscriptionRoutes.list, { query: {} }),
      ];
      expect(JSON.stringify(kept)).toContain(problem);
      expect(tokens).toHaveLength(1);
      holdsNoKey([kept, world.server.logs.lines], tokens);
    },
  );
});

describe("a sign-in provider that throws what it was given", () => {
  /** Which of its callbacks throws. */
  let where: "normalize" | "check" | "begin" | "complete" | null = null;
  const at = (callback: NonNullable<typeof where>, ...given: unknown[]) => {
    if (where === callback) fail(given.join(" "));
  };
  const slip = "a slip worth one sign-in";
  const gate: RedirectProvider = {
    shape: "redirect",
    type: "gate",
    displayName: "Gate",
    form: {
      sections: [{ controls: [{ kind: "text", key: "desk", label: "Desk" }, keyControl] }],
    },
    identifies: [],
    verifiesAddresses: false,
    registration: () => [],
    answers: { by: "query" },
    async normalize(_services, value, secrets) {
      at("normalize", secrets.key);
      return { settings: value };
    },
    async check() {
      at("check", KEY);
      return { ok: true };
    },
    async begin(_services, { secrets, addresses }, { state }) {
      at("begin", secrets.key);
      return { redirectUrl: `${addresses.callback}?${new URLSearchParams({ state, slip })}` };
    },
    async complete(_services, { secrets }, { url }) {
      at("complete", secrets.key, url.searchParams.get("slip"));
      throw new SignInError("invalid-response");
    },
  };
  let server: TestServer;
  let admin: TestClient;
  let browser: Browser;
  let id: string;
  beforeAll(async () => {
    server = await createTestServer({ signIn: createSignInRegistry([gate]) });
    admin = await server.setupAdmin();
    const { kinds } = await admin.ok(signInProviderRoutes.kinds, {});
    const kind = kinds.find((each) => each.type === "gate");
    const made = await admin.ok(signInProviderRoutes.create, {
      body: {
        type: "gate",
        slug: kind?.slug ?? "",
        name: "Front gate",
        settings: { desk: "north", key: KEY },
        admission: DEFAULT_ADMISSION,
      },
    });
    id = made.id;
    await admin.ok(signInProviderRoutes.setEnabled, {
      params: { id },
      body: { enabled: true },
    });
    browser = new Browser(server);
    const [name = "", value = ""] = (admin.cookie ?? "").split("=");
    browser.jar.set(name, { value, path: "/" });
  });
  afterAll(() => server.stop());
  beforeEach(() => {
    where = null;
  });

  /** Runs a trial to where the administrator's page completes it; what the route answers. */
  async function trial() {
    const { revision } = await admin.ok(signInProviderRoutes.get, { params: { id } });
    const { redirectUrl } = await browser.ok(signInProviderRoutes.startTrial, {
      params: { id },
      body: { revision },
    });
    const back = await browser.follow(redirectUrl);
    const response = decodeURIComponent(new URL(back.url).hash.replace(/^#trial=/, ""));
    return browser.call(signInProviderRoutes.completeTrial, { params: { id }, body: { response } });
  }

  const asked = {
    normalize: async () => {
      const { revision } = await admin.ok(signInProviderRoutes.get, { params: { id } });
      const body = { revision, settings: { desk: "south" } };
      return admin.call(signInProviderRoutes.update, { params: { id }, body });
    },
    check: () =>
      admin.call(signInProviderRoutes.check, {
        body: { type: "gate", settings: { desk: "north", key: KEY } },
      }),
    begin: () => new Browser(server).call(authRoutes.startProvider, { params: { id }, body: {} }),
    complete: trial,
  };

  it.each(["normalize", "check", "begin", "complete"] as const)(
    "answers and logs %s without the key",
    async (callback) => {
      for (const error of [quoting, ordinary]) {
        where = callback;
        thrown = error;
        const { status, body } = await asked[callback]();
        expect(status, JSON.stringify(body)).toBeGreaterThanOrEqual(500);
        holdsNoKey([body, server.logs.lines]);
        expect(JSON.stringify([body, server.logs.lines])).not.toContain(slip);
      }
      expect(server.logs.lines).toContainEqual(
        expect.objectContaining({ level: "warn", signInProvider: "gate", thrown: "HeaderError" }),
      );
    },
  );

  it("sends a browser whose sign-in it fails back to the sign-in page", async () => {
    where = "complete";
    for (const error of [quoting, ordinary]) {
      thrown = error;
      const visitor = new Browser(server);
      const { redirectUrl } = await visitor.ok(authRoutes.startProvider, {
        params: { id },
        body: {},
      });
      const end = new URL((await visitor.follow(redirectUrl)).url);
      expect(end.origin).toBe(ORIGIN);
      expect(end.searchParams.get("failed")).toBe("interrupted");
    }
    holdsNoKey(server.logs.lines);
  });
});

describe("a driver that throws what it was given", () => {
  /** Which of its calls throws. */
  let where: "connect" | "test" | "close" = "test";
  const state = fakeState();
  state.password = KEY;
  const base = createFakeDriver(state, "vault");
  const at = (call: typeof where, config: FormValue) => {
    if (where === call) fail(config.password);
  };
  const driver: Driver = {
    ...base,
    async connect(config, context) {
      at("connect", config);
      const connection = await base.connect(config, context);
      return {
        ...connection,
        async test() {
          at("test", config);
          return connection.test();
        },
        async close() {
          at("close", config);
          await connection.close();
        },
      };
    },
  };
  const settings = { host: "h", database: "d", password: KEY };
  let server: TestServer;
  let admin: TestClient;
  /** One source for each thing that throws, so none is asked over a connection already open. */
  let ids: string[];
  beforeAll(async () => {
    server = await createTestServer({ engines: [{ driver, dialect: postgres }] });
    admin = await server.setupAdmin();
    ids = [];
    for (const name of ["One", "Two", "Three", "Four"]) {
      const body = { name, engine: "vault", settings, access: "query" as const };
      ids.push((await admin.ok(datasourceRoutes.create, { body })).id);
    }
  });
  afterAll(() => server.stop());

  it.each(["connect", "test"] as const)(
    "tells no secret of its form where it throws at %s",
    async (call) => {
      where = call;
      for (const error of [quoting, ordinary]) {
        thrown = error;
        const told = [
          await admin.call(datasourceRoutes.test, { body: { engine: "vault", settings } }),
          await admin.call(datasourceRoutes.testSaved, { params: { id: ids.pop() ?? "" } }),
        ];
        for (const { status, body } of told) {
          expect(status).toBeGreaterThanOrEqual(500);
          expect(JSON.stringify(body)).toContain(
            error === quoting ? QUOTED : "in a way the driver did not explain",
          );
        }
        holdsNoKey([told.map(({ body }) => body), server.logs.lines]);
      }
      // What it said is in the log, without the key: the answer sends an administrator there.
      expect(server.logs.lines).toContainEqual(
        expect.objectContaining({
          msg: "A connection test failed unexpectedly.",
          error: expect.objectContaining({
            name: "TypeError",
            message: "Invalid header: authorization [hidden]",
          }),
        }),
      );
    },
  );

  it("tells none in the log where it throws as a tested connection is closed", async () => {
    where = "close";
    thrown = ordinary;
    await admin.ok(datasourceRoutes.test, { body: { engine: "vault", settings } });
    await waitFor(
      () => server.logs.lines.some((line) => line.msg === "Closing a tested connection failed."),
      "the word of the close that failed",
    );
    holdsNoKey(server.logs.lines);
  });
});

describe("a secret too short to take out of ordinary words", () => {
  const told = (message: string, details?: Record<string, string>) => {
    try {
      callPart(
        { logger: memoryLogger() },
        { failed: "It did not work.", secrets: ["port"], about: {} },
        () => {
          throw new NoviError("unavailable", message, details ? { details } : {});
        },
      );
    } catch (error) {
      return (error as NoviError).toBody().error;
    }
  };

  it("costs the words it is in, and no others", () => {
    expect(told("The relay refused sign-in.", { kind: "sign-in", said: "535 port" })).toEqual({
      code: "unavailable",
      message: "The relay refused sign-in.",
      details: { kind: "sign-in" },
    });
    expect(told("The relay refused port.")).toEqual({
      code: "unavailable",
      message: "It did not work.",
    });
  });
});
