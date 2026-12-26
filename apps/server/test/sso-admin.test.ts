import {
  ADMIN_GROUP_ID,
  authRoutes,
  DEFAULT_ADMISSION,
  type FormValue,
  meRoutes,
  signInProviderRoutes,
  signInSettingsRoutes,
  userRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { recoveryLink } from "../src/identity/accounts.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { Browser } from "./support/browser.ts";
import { startTestProvider, type TestPerson } from "./support/oidc-provider.ts";
import { createTestServer, ORIGIN, TEST_KEY, type TestClient } from "./support/server.ts";
import { CLIENT_ID, CLIENT_SECRET, person, type SsoWorld, ssoWorld } from "./support/sso.ts";

/**
 * What an administrator does to set a provider up: Check, saving by
 * revision, a trial, requiring single sign-on; who may do each; and that
 * nothing a provider sent reaches the logs or the audit.
 */

let world: SsoWorld;
beforeAll(async () => {
  world = await ssoWorld({ admission: { newPeople: "anyone" } });
});
afterAll(() => world.stop());
afterEach(() => {
  world.idp.misbehave = {};
});

const check = (settings: Record<string, string>, on: SsoWorld = world) =>
  on.admin.ok(signInProviderRoutes.check, { body: { type: "oidc", settings } });

describe("Check", () => {
  it("passes a provider that publishes what sign-in needs", async () => {
    expect(await check({ issuer: world.idp.issuer, clientId: CLIENT_ID })).toEqual({ ok: true });
  });

  const problems: [string, () => Record<string, string>, () => void, RegExp][] = [
    [
      "an issuer nothing answers at",
      () => ({ issuer: "http://127.0.0.1:1", clientId: "x" }),
      () => {},
      /could not connect/,
    ],
    [
      "an address that is not an issuer",
      () => ({ issuer: `${world.idp.issuer}/nothing`, clientId: "x" }),
      () => {},
      /not an OpenID Connect issuer/,
    ],
    [
      "an issuer that names another",
      () => ({ issuer: world.idp.issuer, clientId: "x" }),
      () => {
        world.idp.misbehave = { discoveryIssuer: "http://127.0.0.1:9/elsewhere" };
      },
      /names another address as its issuer/,
    ],
    [
      "an issuer with no keys",
      () => ({ issuer: world.idp.issuer, clientId: "x" }),
      () => {
        world.idp.misbehave = { emptyKeys: true };
      },
      /publishes no keys/,
    ],
    [
      "an issuer with no keys address",
      () => ({ issuer: world.idp.issuer, clientId: "x" }),
      () => {
        world.idp.misbehave = { noJwksUri: true };
      },
      /publishes no keys/,
    ],
    [
      "an issuer that redirects to a host Novi never reaches",
      () => ({ issuer: world.idp.issuer, clientId: "x" }),
      () => {
        world.idp.misbehave = { discoveryRedirect: "http://169.254.169.254/latest/meta-data/" };
      },
      /redirect/,
    ],
    [
      "an issuer that answers slowly",
      () => ({ issuer: world.idp.issuer, clientId: "x" }),
      () => {
        world.idp.misbehave = { discoveryDelayMs: 4000 };
      },
      /did not answer/,
    ],
    [
      "an issuer whose answer never ends",
      () => ({ issuer: world.idp.issuer, clientId: "x" }),
      () => {
        world.idp.misbehave = { discoveryEndless: true };
      },
      /sent more than/,
    ],
    [
      "a cloud metadata address",
      () => ({ issuer: "https://169.254.169.254", clientId: "x" }),
      () => {},
      /operator does not let Novi reach/,
    ],
    [
      "a plain http issuer elsewhere",
      () => ({ issuer: "http://login.example.com", clientId: "x" }),
      () => {},
      /starts with https/,
    ],
  ];
  it.each(problems)("says what is wrong with %s", async (_name, settings, misbehave, said) => {
    misbehave();
    const answer = await check(settings());
    expect(answer.ok).toBe(false);
    expect(answer.ok ? "" : answer.problem).toMatch(said);
  });

  it("says what to set when the operator's host rules refuse the issuer, and refuses to sign in through it", async () => {
    // Saving does not reach the issuer, so a provider can be saved; nothing reaches it after.
    const fenced = await ssoWorld({ env: { NOVI_ALLOWED_HOSTS: "10.0.0.0/8" } });
    try {
      const answer = await check({ issuer: fenced.idp.issuer, clientId: CLIENT_ID }, fenced);
      expect(answer).toEqual({ ok: false, problem: expect.stringMatching(/NOVI_ALLOWED_HOSTS/) });
      const started = await new Browser(fenced.server).call(authRoutes.startProvider, {
        params: { id: fenced.provider.id },
        body: {},
      });
      expect(started.status).toBe(503);
      expect(fenced.idp.requests).toEqual([]);
    } finally {
      await fenced.stop();
    }
  });

  it("refuses plain http even at a loopback address unless the operator allows it", async () => {
    const strict = await createTestServer();
    try {
      const admin = await strict.setupAdmin();
      const error = await admin.fails(
        signInProviderRoutes.create,
        {
          body: {
            type: "oidc",
            slug: "oidc",
            name: "Local",
            settings: { issuer: world.idp.issuer, clientId: "x" },
          },
        },
        "invalid-request",
      );
      expect(error.message).toMatch(/NOVI_SIGN_IN_LOOPBACK_HTTP/);
    } finally {
      await strict.stop();
    }
  });
});

describe("saving", () => {
  it("is by revision, keeps the secret when it is not sent again, and never returns it", async () => {
    const read = await world.admin.ok(signInProviderRoutes.get, {
      params: { id: world.provider.id },
    });
    expect(read.secrets).toEqual({ clientSecret: { set: true } });
    expect(JSON.stringify(read)).not.toContain(CLIENT_SECRET);
    const saved = await world.admin.ok(signInProviderRoutes.update, {
      params: { id: world.provider.id },
      body: {
        revision: read.revision,
        name: "Acme",
        settings: { issuer: world.idp.issuer, clientId: CLIENT_ID },
      },
    });
    expect(saved.revision).toBe(read.revision + 1);
    expect(saved.secrets).toEqual({ clientSecret: { set: true } });
    // The secret kept still signs people in.
    expect(
      (await world.signIn(person("kept-1", { email: "kept@example.com", email_verified: true })))
        .failed,
    ).toBeNull();
    const stale = await world.admin.call(signInProviderRoutes.update, {
      params: { id: world.provider.id },
      body: { revision: read.revision, name: "Overwritten" },
    });
    expect(stale.status).toBe(409);
    world.provider = saved;
  });

  it("enables apart from saving, without raising the revision", async () => {
    const read = await world.admin.ok(signInProviderRoutes.get, {
      params: { id: world.provider.id },
    });
    const off = await world.admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: world.provider.id },
      body: { enabled: false },
    });
    expect(off.revision).toBe(read.revision);
    const on = await world.admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: world.provider.id },
      body: { enabled: true },
    });
    expect(on.enabled).toBe(true);
    world.provider = on;
  });

  it("offers each kind with its form and what to register at the provider, where it is told of Novi", async () => {
    const { kinds } = await world.admin.ok(signInProviderRoutes.kinds, {});
    const oidc = kinds.find((kind) => kind.type === "oidc");
    expect(oidc).toMatchObject({
      shape: "redirect",
      slug: "oidc-2",
      registration: [{ label: "Callback address", value: `${ORIGIN}/auth/oidc-2/callback` }],
    });
    for (const { shape, slug, registration } of kinds) {
      expect(registration.map((one) => one.value).includes(`${ORIGIN}/auth/${slug}/callback`)).toBe(
        shape === "redirect",
      );
    }
    expect(new Set(kinds.map((kind) => kind.shape))).toEqual(
      new Set(["redirect", "credentials", "per-request"]),
    );
    const keys = oidc?.form.sections.flatMap((section) => section.controls.map((c) => c.key));
    expect(keys).toEqual(["issuer", "clientId", "clientSecret", "scopes"]);
    const taken = await world.admin.call(signInProviderRoutes.create, {
      body: {
        type: "oidc",
        slug: "oidc",
        name: "Twin",
        settings: { issuer: world.idp.issuer, clientId: "x" },
      },
    });
    expect(taken.status).toBe(409);
  });

  it("says how many people sign in through a provider", async () => {
    const { providers } = await world.admin.ok(signInProviderRoutes.list, {});
    expect(providers[0]?.people).toBeGreaterThan(0);
  });
});

/** A browser holding the administrator's own session, as their page does. */
function adminBrowser(client: TestClient, on: SsoWorld = world): Browser {
  const browser = new Browser(on.server);
  const [name, value] = (client.cookie ?? "").split("=");
  browser.jar.set(name ?? "", { value: value ?? "", path: "/" });
  return browser;
}

/** Begins a trial as the provider's page does, of the provider as it is now. */
async function startTrial(browser: Browser, id = world.provider.id) {
  const { revision } = await browser.ok(signInProviderRoutes.get, { params: { id } });
  return browser.ok(signInProviderRoutes.startTrial, { params: { id }, body: { revision } });
}

async function runTrial(who: TestPerson, browser = adminBrowser(world.admin)) {
  world.idp.approveAs(who);
  const { redirectUrl } = await startTrial(browser);
  const atProvider = await browser.visit(redirectUrl);
  const back = await browser.visit(atProvider.location ?? "");
  return { browser, back: new URL(back.location ?? "", ORIGIN) };
}

describe("a trial", () => {
  it("shows once, to the administrator who ran it, what came back and what Novi would do, and changes nothing", async () => {
    const counts = async () =>
      rowsOf(
        await world.server.services.db.execute(
          sql`select (select count(*) from users)::int as users, (select count(*) from identities)::int as identities, (select count(*) from sessions)::int as sessions`,
        ),
      )[0];
    const before = await counts();
    const who = person("trial-1", {
      email: "trial@example.com",
      email_verified: true,
      name: "Tria Trial",
      groups: ["one", "two"],
    });
    const { browser, back } = await runTrial(who);
    expect(back.pathname).toBe(`/admin/sign-in/${world.provider.id}`);
    const response = decodeURIComponent(back.hash.replace(/^#trial=/, ""));
    expect(response).toMatch(/state=/);
    const answer = await browser.ok(signInProviderRoutes.completeTrial, {
      params: { id: world.provider.id },
      body: { response },
    });
    expect(answer).toMatchObject({
      status: "signed-in",
      identity: {
        subject: "trial-1",
        email: "trial@example.com",
        emailVerified: true,
        name: "Tria Trial",
      },
      decision: { admitted: true, account: { kind: "created", email: "trial@example.com" } },
    });
    if (answer.status !== "signed-in") throw new Error("not signed in");
    expect(answer.claims.find((claim) => claim.name === "groups")?.value).toEqual(["one", "two"]);
    expect(answer.claims.find((claim) => claim.name === "locale")?.value).toBe("en-GB");
    expect(await counts()).toEqual(before);
    // Once.
    const again = await browser.ok(signInProviderRoutes.completeTrial, {
      params: { id: world.provider.id },
      body: { response },
    });
    expect(again).toEqual({ status: "failed", failure: "expired", problem: null });
  });

  it("is not completed by another administrator", async () => {
    const other = await world.server.addUser(world.admin, {
      email: "second-admin@example.com",
      name: "Second Admin",
      groupIds: [ADMIN_GROUP_ID],
    });
    const { browser, back } = await runTrial(
      person("trial-2", { email: "t2@example.com", email_verified: true }),
    );
    const response = decodeURIComponent(back.hash.replace(/^#trial=/, ""));
    const answer = await other.ok(signInProviderRoutes.completeTrial, {
      params: { id: world.provider.id },
      body: { response },
    });
    expect(answer).toMatchObject({ status: "failed", failure: "expired" });
    // Still there for the one who ran it.
    const own = await browser.ok(signInProviderRoutes.completeTrial, {
      params: { id: world.provider.id },
      body: { response },
    });
    expect(own.status).toBe("signed-in");
  });

  it("says, in Novi's words, what was wrong with a response", async () => {
    world.idp.misbehave = { nonce: "not the one" };
    const { browser, back } = await runTrial(person("trial-3", { email: "t3@example.com" }));
    const answer = await browser.ok(signInProviderRoutes.completeTrial, {
      params: { id: world.provider.id },
      body: { response: decodeURIComponent(back.hash.replace(/^#trial=/, "")) },
    });
    expect(answer).toEqual({
      status: "failed",
      failure: "invalid-response",
      problem: { name: "nonce", words: "The ID token does not belong to this sign-in." },
    });
  });

  it("goes nowhere when the provider changed since the page showed it", async () => {
    const browser = adminBrowser(world.admin);
    const { revision, name } = await browser.ok(signInProviderRoutes.get, {
      params: { id: world.provider.id },
    });
    await world.change({ sessionHours: 24 });
    const asked = world.idp.requests.length;
    const refused = await browser.fails(signInProviderRoutes.startTrial, {
      params: { id: world.provider.id },
      body: { revision },
    });
    expect(refused).toMatchObject({
      code: "conflict",
      message: `Someone changed ${name} since you opened it. Reload the page to see how it is now, then try it.`,
    });
    expect(world.idp.requests).toHaveLength(asked);
  });

  it("runs on a provider that is turned off, and sends a failure back to its page", async () => {
    await world.admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: world.provider.id },
      body: { enabled: false },
    });
    try {
      const browser = adminBrowser(world.admin);
      world.idp.approveAs(person("trial-4", { email: "t4@example.com" }));
      const { redirectUrl } = await startTrial(browser);
      const atProvider = await browser.visit(redirectUrl);
      // Back without the binding cookie.
      const stranger = adminBrowser(world.admin);
      const back = await stranger.visit(atProvider.location ?? "");
      expect(back.location).toBe(`/admin/sign-in/${world.provider.id}?trial-failed=other-browser`);
    } finally {
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id: world.provider.id },
        body: { enabled: true },
      });
    }
  });
});

describe("requiring single sign-on", () => {
  let required: SsoWorld;
  let ada: Browser;
  beforeAll(async () => {
    required = await ssoWorld({
      admission: { newPeople: "none", domains: ["example.com"], existingAccounts: true },
    });
  });
  afterAll(() => required.stop());

  it("is turned on only by an administrator whose session began through an enabled provider", async () => {
    const settings = await required.admin.ok(signInSettingsRoutes.get, {});
    expect(settings).toMatchObject({ required: false, cannotRequire: "not-through-provider" });
    const refused = await required.admin.call(signInSettingsRoutes.update, {
      body: { revision: settings.revision, required: true },
    });
    expect(refused.status).toBe(403);
    // Ada, the administrator, signs in through the provider: her address joins her account.
    const result = await required.signIn(
      person("ada-at-acme", { email: "admin@example.com", email_verified: true }),
    );
    expect(result.failed).toBeNull();
    ada = result.browser;
    const through = await ada.ok(signInSettingsRoutes.get, {});
    expect(through.cannotRequire).toBeNull();
  });

  it("says who could not sign in were it required", async () => {
    const outside = await required.admin.ok(userRoutes.create, {
      body: { email: "outsider@other.example", name: "Out Sider" },
    });
    const settings = await ada.ok(signInSettingsRoutes.get, {});
    expect(settings.stranded.people.map((p) => p.email)).toEqual(["outsider@other.example"]);
    expect(settings.stranded.total).toBe(1);
    expect(outside.invitation).not.toBeNull();
  });

  it("stops passwords and their links for everyone, but not the recovery command's", async () => {
    const invited = await required.admin.ok(userRoutes.create, {
      body: { email: "before@example.com", name: "Invited Before" },
    });
    const token = invited.invitation?.url.split("#token=")[1] ?? "";
    const settings = await ada.ok(signInSettingsRoutes.get, {});
    const on = await ada.ok(signInSettingsRoutes.update, {
      body: { revision: settings.revision, required: true },
    });
    expect(on.required).toBe(true);

    const anyone = new Browser(required.server);
    const status = await anyone.ok(authRoutes.status, {});
    expect(status.methods.map((method) => method.shape)).toEqual(["redirect"]);
    const password = await anyone.fails(authRoutes.signIn, {
      body: { email: "admin@example.com", password: "correct horse" },
    });
    expect(password.code).toBe("forbidden");
    expect((await anyone.fails(authRoutes.inspectLink, { body: { token } })).code).toBe(
      "forbidden",
    );
    expect(
      (
        await anyone.fails(authRoutes.completeLink, {
          body: { token, password: "a fine password" },
        })
      ).code,
    ).toBe("forbidden");
    const added = await ada.ok(userRoutes.create, {
      body: { email: "after@example.com", name: "After" },
    });
    expect(added.invitation).toBeNull();
    expect(
      (await ada.fails(userRoutes.passwordReset, { params: { id: added.user.id } })).code,
    ).toBe("conflict");
    expect((await ada.fails(userRoutes.invite, { params: { id: added.user.id } })).code).toBe(
      "conflict",
    );
    // Someone invited before signs in through the provider to the account they were given.
    const first = await required.signIn(
      person("before-at-acme", { email: "before@example.com", email_verified: true }),
    );
    expect((await first.browser.ok(meRoutes.get, {})).user.id).toBe(invited.user.id);

    // The way back in when locked out.
    const recovery = await recoveryLink(required.server.services, "admin@example.com");
    const recoveryToken = recovery.url.split("#token=")[1] ?? "";
    expect((await anyone.ok(authRoutes.inspectLink, { body: { token: recoveryToken } })).kind).toBe(
      "password-reset",
    );
    const recovered = await anyone.ok(authRoutes.completeLink, {
      body: { token: recoveryToken, password: "a recovered password" },
    });
    expect(recovered.isAdmin).toBe(true);
    expect(recovered.signIn.canChangePassword).toBe(false);
    // Setting a password ended her other sessions; she goes on in the recovered one.
    expect((await ada.call(meRoutes.get, {})).status).toBe(401);
    ada = anyone;
  });

  it("takes the provider's secret again from who came back so, after the server's key was replaced", async () => {
    const { services } = required.server;
    const [id, replaced] = [required.provider.id, createSecretBox([Buffer.alloc(32, 9)])];
    services.secrets = replaced;
    const read = await ada.ok(signInProviderRoutes.get, { params: { id } });
    // Not its value, nor an error: a secret to enter again.
    expect(read.secrets).toEqual({ clientSecret: { set: true, lost: true } });
    const start = await new Browser(required.server).fails(authRoutes.startProvider, {
      params: { id },
      body: {},
    });
    expect(start).toMatchObject({ code: "unavailable" });
    expect(start.message).toMatch(/is not set up so that Novi can sign people in/);

    const settings = { issuer: required.idp.issuer, clientId: CLIENT_ID };
    const update = (body: { revision: number; name?: string; settings?: FormValue }) => ({
      params: { id },
      body,
    });
    const kept = await ada.fails(
      signInProviderRoutes.update,
      update({ revision: read.revision, settings }),
    );
    expect(kept).toMatchObject({ code: "invalid-request", details: { field: "clientSecret" } });
    expect(kept.message).toBe(
      "The saved Client secret cannot be read with this server's secret key. Enter it again, or remove it.",
    );
    // What says nothing of the settings needs no secret.
    const renamed = await ada.ok(
      signInProviderRoutes.update,
      update({ revision: read.revision, name: "Acme again" }),
    );
    expect(renamed.secrets).toEqual({ clientSecret: { set: true, lost: true } });

    const opened = vi.spyOn(replaced, "open");
    const whole = { ...settings, clientSecret: CLIENT_SECRET };
    const stale = await ada.fails(
      signInProviderRoutes.update,
      update({ revision: read.revision, settings: whole }),
    );
    expect(stale.code).toBe("conflict");
    expect(opened).not.toHaveBeenCalled();
    const saved = await ada.ok(
      signInProviderRoutes.update,
      update({ revision: renamed.revision, settings: whole }),
    );
    expect(saved.secrets).toEqual({ clientSecret: { set: true } });
    const again = await required.signIn(
      person("before-at-acme", { email: "before@example.com", email_verified: true }),
    );
    expect(again.failed).toBeNull();
    services.secrets = createSecretBox([Buffer.alloc(32, 9), TEST_KEY]);
  });

  it("refuses to turn off or delete the last enabled provider while it is required", async () => {
    expect(
      (
        await ada.fails(signInProviderRoutes.setEnabled, {
          params: { id: required.provider.id },
          body: { enabled: false },
        })
      ).code,
    ).toBe("conflict");
    expect(
      (await ada.fails(signInProviderRoutes.delete, { params: { id: required.provider.id } })).code,
    ).toBe("conflict");
  });

  it("is turned off by any administrator, a recovered one included", async () => {
    const settings = await ada.ok(signInSettingsRoutes.get, {});
    const off = await ada.ok(signInSettingsRoutes.update, {
      body: { revision: settings.revision, required: false },
    });
    expect(off.required).toBe(false);
    const status = await new Browser(required.server).ok(authRoutes.status, {});
    expect(status.methods.map((method) => method.shape)).toEqual(["credentials", "redirect"]);
  });
});

describe("who may use the administrator's routes", () => {
  type Who = "admin" | "person" | "nobody";
  let clients: Record<Who, Browser>;
  beforeAll(async () => {
    const someone = await world.server.addUser(world.admin, {
      email: "plain@example.com",
      name: "Plain",
    });
    clients = {
      admin: adminBrowser(world.admin),
      person: adminBrowser(someone),
      nobody: new Browser(world.server),
    };
  });

  type Call = (client: Browser) => Promise<{ status: number; body: unknown }>;
  const id = () => world.provider.id;
  const routes: [string, Call][] = [
    ["kinds", (client) => client.call(signInProviderRoutes.kinds, {})],
    ["list", (client) => client.call(signInProviderRoutes.list, {})],
    ["get", (client) => client.call(signInProviderRoutes.get, { params: { id: id() } })],
    [
      "create",
      (client) =>
        client.call(signInProviderRoutes.create, {
          body: {
            type: "oidc",
            slug: `access-${Math.random().toString(36).slice(2, 8)}`,
            name: "Made in a test",
            settings: { issuer: world.idp.issuer, clientId: "x" },
            admission: DEFAULT_ADMISSION,
          },
        }),
    ],
    [
      "update",
      (client) =>
        client.call(signInProviderRoutes.update, {
          params: { id: id() },
          body: { revision: 1_000_000 },
        }),
    ],
    [
      "enable",
      (client) =>
        client.call(signInProviderRoutes.setEnabled, {
          params: { id: id() },
          body: { enabled: true },
        }),
    ],
    [
      "check",
      (client) =>
        client.call(signInProviderRoutes.check, {
          body: { type: "oidc", settings: { issuer: world.idp.issuer, clientId: "x" } },
        }),
    ],
    [
      "start a trial",
      (client) =>
        client.call(signInProviderRoutes.startTrial, {
          params: { id: id() },
          body: { revision: 1 },
        }),
    ],
    [
      "try here",
      (client) =>
        client.call(signInProviderRoutes.tryHere, {
          params: { id: id() },
          body: { revision: 1, name: "x" },
        }),
    ],
    [
      "complete a trial",
      (client) =>
        client.call(signInProviderRoutes.completeTrial, {
          params: { id: id() },
          body: { response: "state=nothing" },
        }),
    ],
    ["read the requirement", (client) => client.call(signInSettingsRoutes.get, {})],
    [
      "change the requirement",
      (client) =>
        client.call(signInSettingsRoutes.update, { body: { revision: 0, required: false } }),
    ],
    [
      "delete",
      (client) =>
        client.call(signInProviderRoutes.delete, {
          params: { id: "00000000-0000-7000-8000-00000000dead" },
        }),
    ],
  ];
  const expected: Record<Who, string> = {
    admin: "allowed",
    person: "forbidden",
    nobody: "unauthenticated",
  };
  const cases = routes.flatMap(([name, make]) =>
    (["admin", "person", "nobody"] as const).map((who) => [name, who, make] as const),
  );

  it.each(cases)("%s, as %s", async (name, who, call) => {
    const answer = await call(clients[who]);
    const outcome =
      answer.status === 200 ? "allowed" : (answer.body as { error: { code: string } }).error.code;
    if (who === "admin") {
      // An administrator is let through to the route itself, which may then refuse what was sent.
      expect(["unauthenticated", "forbidden"]).not.toContain(outcome);
      if (name === "update") expect(outcome).toBe("conflict");
      if (name === "delete") expect(outcome).toBe("not-found");
    } else {
      expect(outcome).toBe(expected[who]);
    }
  });

  it("lets anyone begin a sign-in at an enabled provider", async () => {
    const answer = await new Browser(world.server).call(authRoutes.startProvider, {
      params: { id: world.provider.id },
      body: {},
    });
    expect(answer.status).toBe(200);
  });
});

describe("what a sign-in writes", () => {
  it("holds no code, token, secret, or claim value", async () => {
    const watched = await ssoWorld({
      admission: { newPeople: "anyone" },
      attributeMappings: [{ claim: "badge", attribute: "badge" }],
    });
    try {
      const marker = "claim-value-7f3a91";
      const who = person("leak-subject-1", {
        email: "leak.check@example.com",
        email_verified: true,
        name: "Leak Check",
        badge: marker,
        groups: [`${marker}-group`],
      });
      expect((await watched.signIn(who)).failed).toBeNull();
      for (const misbehave of [
        { authorizeError: "access_denied" },
        { tokenError: "invalid_grant" },
        { nonce: marker },
        { signing: "unpublished" as const },
      ]) {
        watched.idp.misbehave = misbehave;
        expect((await watched.signIn(who)).failed).not.toBeNull();
      }
      watched.idp.misbehave = {};
      const admin = adminBrowser(watched.admin, watched);
      watched.idp.approveAs(who);
      const { redirectUrl } = await startTrial(admin, watched.provider.id);
      const back = await admin.visit((await admin.visit(redirectUrl)).location ?? "");
      await admin.ok(signInProviderRoutes.completeTrial, {
        params: { id: watched.provider.id },
        body: {
          response: decodeURIComponent(
            new URL(back.location ?? "", ORIGIN).hash.replace(/^#trial=/, ""),
          ),
        },
      });

      const db = watched.server.services.db;
      const written = JSON.stringify({
        logs: watched.server.logs.lines,
        audit: rowsOf(await db.execute(sql`select * from audit_events`)),
        attempts: rowsOf(await db.execute(sql`select * from sign_in_transactions`)),
        providers: rowsOf(await db.execute(sql`select * from sign_in_providers`)),
        limits: rowsOf(await db.execute(sql`select * from rate_limits`)),
      });
      const forbidden = [
        ...watched.idp.issued,
        CLIENT_SECRET,
        marker,
        "leak.check@example.com",
        "Leak Check",
        "hunter2",
        "provider text",
      ];
      expect(watched.idp.issued.length).toBeGreaterThan(4);
      for (const text of forbidden) expect(written).not.toContain(text);
    } finally {
      await watched.stop();
    }
  });
});

describe("a second provider beside the first", () => {
  it("signs people in through its own callback, and lists both on the sign-in page", async () => {
    const second = await startTestProvider({
      clients: [
        {
          clientId: "second",
          clientSecret: "two",
          redirectUris: [`${ORIGIN}/auth/oidc-2/callback`],
        },
      ],
    });
    try {
      const { kinds } = await world.admin.ok(signInProviderRoutes.kinds, {});
      const made = await world.admin.ok(signInProviderRoutes.create, {
        body: {
          type: "oidc",
          slug: kinds.find((kind) => kind.type === "oidc")?.slug ?? "",
          name: "Beta",
          settings: { issuer: second.issuer, clientId: "second", clientSecret: "two" },
          admission: { ...DEFAULT_ADMISSION, newPeople: "anyone" },
        },
      });
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id: made.id },
        body: { enabled: true },
      });
      const status = await new Browser(world.server).ok(authRoutes.status, {});
      expect(status.methods.filter((m) => m.shape === "redirect").map((m) => m.name)).toEqual([
        "Acme",
        "Beta",
      ]);
      second.approveAs(person("beta-1", { email: "beta@example.com", email_verified: true }));
      const browser = new Browser(world.server);
      const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
        params: { id: made.id },
        body: {},
      });
      expect(new URL(redirectUrl).searchParams.get("redirect_uri")).toBe(
        `${ORIGIN}/auth/oidc-2/callback`,
      );
      const end = await browser.follow(redirectUrl);
      expect(new URL(end.url).searchParams.get("failed")).toBeNull();
      // A callback of one provider does not complete another's attempt.
      second.approveAs(person("beta-2", { email: "beta2@example.com", email_verified: true }));
      const other = new Browser(world.server);
      const started = await other.ok(authRoutes.startProvider, {
        params: { id: made.id },
        body: {},
      });
      const atProvider = await other.visit(started.redirectUrl);
      const crossed = (atProvider.location ?? "").replace("/auth/oidc-2/", "/auth/oidc/");
      const visit = await other.visit(crossed);
      expect(new URL(visit.location ?? "", ORIGIN).searchParams.get("failed")).toBe("expired");
    } finally {
      await second.close();
    }
  });
});
