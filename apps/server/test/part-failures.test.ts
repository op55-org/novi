import {
  authRoutes,
  DEFAULT_ADMISSION,
  NoviError,
  signInProviderRoutes,
  subscriptionRoutes,
} from "@novi/core";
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
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What a channel or a sign-in provider throws, whoever wrote it, against a
 * secret it was given: the secret reaches no answer, no log line, and no
 * row, in any form an error may quote it.
 */

const KEY = "the gateway's own key";
const inBase64 = Buffer.from(KEY).toString("base64");

/** What the part throws next, given its key; nothing when null. */
let thrown: ((key: string) => Error) | null = null;
function fail(key: unknown): void {
  if (thrown !== null) throw thrown(String(key));
}
beforeEach(() => {
  thrown = null;
});

/** An error of Novi's kind that quotes the key in its words and in its details. */
const quoting = (key: string) =>
  new NoviError("unavailable", `The gateway did not take ${key}.`, {
    details: { kind: "gateway", sent: `Bearer ${Buffer.from(key).toString("base64")}` },
    cause: new Error(key),
  });
/** What a library throws when a header will not do. */
class HeaderError extends TypeError {}
const ordinary = (key: string) =>
  new HeaderError(`Invalid header: authorization ${key}`, { cause: new Error(key) });

/** Fails when `kept` holds the key as it is or as it was sent. */
function holdsNoKey(kept: unknown): void {
  const text = JSON.stringify(kept);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(inBase64);
}

const keyControl = { kind: "secret" as const, key: "key", label: "Key", required: true };

describe("a channel that throws what it was given", () => {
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
      async send() {
        fail(value.key);
      },
      close() {},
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
  }, 60_000);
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
        message: "The gateway did not take [hidden].",
        details: { kind: "gateway", sent: "Bearer [hidden]" },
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

  it.each([
    ["a refusal of Novi's kind", quoting, "The gateway did not take [hidden]."],
    ["anything else", ordinary, "Delivery failed."],
  ])("keeps no key in a delivery's problem: %s", async (_what, error, problem) => {
    const { db, jobs } = world.server.services;
    const { id } = await admin.ok(subscriptionRoutes.save, {
      body: {
        edit: null,
        spec: {
          version: 1,
          item: { kind: "question", id: world.ids.questions.byStatus },
          channel: "wire",
          tabId: null,
          parameters: {},
          people: [(await admin.me()).user.id],
          groups: [],
          csv: false,
          schedule: { frequency: "hourly", minute: 5 },
        },
      },
    });
    thrown = error;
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
    holdsNoKey([kept, world.server.logs.lines]);
  });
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
    async normalize(_services, value, secrets) {
      at("normalize", secrets.key);
      return value;
    },
    async check() {
      at("check", KEY);
      return { ok: true };
    },
    async begin(_services, { secrets }, { state, redirectUri }) {
      at("begin", secrets.key);
      return { redirectUrl: `${redirectUri}?${new URLSearchParams({ state, slip })}` };
    },
    async complete(_services, { secrets }, { callbackUrl }) {
      at("complete", secrets.key, callbackUrl.searchParams.get("slip"));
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
  }, 60_000);
  afterAll(() => server.stop());
  beforeEach(() => {
    where = null;
  });

  /** Runs a trial to where the administrator's page completes it; what the route answers. */
  async function trial() {
    const { redirectUrl } = await browser.ok(signInProviderRoutes.startTrial, { params: { id } });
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
