import {
  ADMIN_GROUP_ID,
  authRoutes,
  DEFAULT_ADMISSION,
  type FormValue,
  type SignInProvider,
  signInProviderRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import type { Browser } from "./support/browser.ts";
import {
  CALLBACK,
  ENTITY_ID,
  formIn,
  type SamlWorld,
  SITE,
  samlPerson,
  samlWorld,
} from "./support/saml.ts";
import { metadataXml, type SamlPerson } from "./support/saml-provider.ts";
import { encodeResponse, readAsked, type SamlKey, samlKey } from "./support/saml-xml.ts";
import { createTestServer, makeGroup, type TestClient } from "./support/server.ts";

/**
 * What an administrator does with a SAML provider: sets it up from its
 * metadata or by hand, copies Novi's side to it, tries it, and what Novi
 * says when something is wrong. And that none of it writes down what an
 * answer held.
 */

let world: SamlWorld;
let other: SamlKey;

beforeAll(async () => {
  world = await samlWorld({ admission: { newPeople: "anyone" } });
  other = samlKey();
});
afterAll(() => world.stop());
afterEach(() => world.idp.behave());

const check = async (settings: FormValue, on: SamlWorld = world): Promise<string | null> => {
  const answer = await on.admin.ok(signInProviderRoutes.check, {
    body: { type: "saml", settings },
  });
  return answer.ok ? null : answer.problem;
};

let made = 0;
/** Creates one more provider with `settings`, as the form does. */
const create = (settings: FormValue) =>
  world.admin.call(signInProviderRoutes.create, {
    body: {
      type: "saml",
      slug: `extra-${++made}`,
      name: `Extra ${made}`,
      settings,
      admission: DEFAULT_ADMISSION,
    },
  });

const entered = (changes: FormValue = {}): FormValue => ({
  source: "entered",
  signOnUrl: world.idp.signOnUrl,
  issuer: world.idp.issuer,
  certificates: world.idp.key.certificate,
  ...changes,
});
const metadataOf = (changes: Partial<Parameters<typeof metadataXml>[0]> = {}): string =>
  metadataXml({
    issuer: world.idp.issuer,
    signOnUrl: world.idp.signOnUrl,
    keys: [world.idp.key],
    ...changes,
  });
const pasted = (metadata: string): FormValue => ({ source: "document", metadata });

describe("setting up", () => {
  it("reads the provider's metadata at an address, and keeps what it says", async () => {
    // As the world's provider was set up.
    expect(world.idp.requests[0]).toBe("/metadata");
    expect(world.provider.settings).toEqual({
      source: "entered",
      signOnUrl: world.idp.signOnUrl,
      issuer: world.idp.issuer,
      certificates: world.idp.key.certificate,
      startsThere: false,
    });
  });

  it("reads it pasted, and as entered by hand, to the same settings, asking nobody", async () => {
    const asked = world.idp.requests.length;
    for (const settings of [pasted(metadataOf()), entered()]) {
      const { status, body } = await create(settings);
      expect(status).toBe(200);
      expect((body as SignInProvider).settings).toEqual(world.provider.settings);
    }
    expect(world.idp.requests).toHaveLength(asked);
  });

  it("takes every signing certificate metadata names, each once, and several entered by hand", async () => {
    const both = `${world.idp.key.certificate}\n${other.certificate}`;
    const metadata = metadataOf({ keys: [world.idp.key, other, world.idp.key] });
    for (const settings of [pasted(metadata), entered({ certificates: both })]) {
      const { body } = await create(settings);
      expect((body as SignInProvider).settings.certificates).toBe(both);
    }
    // One certificate as metadata holds it, without its lines.
    const bare = await create(entered({ certificates: other.base64 }));
    expect((bare.body as SignInProvider).settings.certificates).toBe(other.certificate);
    // One that is for encrypting is not one it signs with.
    const encrypting = metadataOf({ keys: [world.idp.key, other] }).replace(
      /use="signing"(?![\s\S]*use="signing")/,
      'use="encryption"',
    );
    const { body } = await create(pasted(encrypting));
    expect((body as SignInProvider).settings.certificates).toBe(world.idp.key.certificate);
  });

  it("does not read the metadata again by itself", async () => {
    const before = world.idp.requests.filter((path) => path === "/metadata").length;
    await world.signIn(samlPerson("again", { email: "again@example.com" }));
    await world.change({ sessionHours: 24 });
    expect(world.idp.requests.filter((path) => path === "/metadata")).toHaveLength(before);
  });

  it("keeps the issuer while anyone signs in through it, and lets its certificates change", async () => {
    await world.signIn(samlPerson("held", { email: "held@example.com" }));
    const update = (settings: FormValue) =>
      world.admin.call(signInProviderRoutes.update, {
        params: { id: world.provider.id },
        body: { revision: world.provider.revision, settings },
      });
    const moved = await update(entered({ issuer: "https://another.example.test" }));
    expect(moved.status).toBeGreaterThanOrEqual(400);
    const renamed = await update(entered({ subjectAttribute: "employeeNumber" }));
    expect(renamed.status).toBeGreaterThanOrEqual(400);
    const both = `${world.idp.key.certificate}\n${other.certificate}`;
    await world.change({ settings: entered({ certificates: both }) });
    expect(world.provider.settings.certificates).toBe(both);
    await world.change({ settings: entered() });
  });
});

describe("Check", () => {
  it("passes what sign-in needs, wherever it comes from", async () => {
    const address = { source: "address", metadataUrl: world.idp.metadataUrl };
    for (const settings of [address, pasted(metadataOf()), entered()]) {
      expect(await check(settings)).toBeNull();
    }
  });

  const answersWith = (body: string, status = 200) => {
    world.idp.metadata = (response) => {
      response.writeHead(status, { "content-type": "application/xml" });
      response.end(body);
    };
  };
  const atAddress = (metadataUrl = world.idp.metadataUrl): FormValue => ({
    source: "address",
    metadataUrl,
  });
  const cases: [name: string, settings: () => FormValue, said: RegExp][] = [
    ["an address nothing answers at", () => atAddress("http://127.0.0.1:1/m"), /could not connect/],
    [
      "an address that answers with an error",
      () => {
        answersWith("no", 404);
        return atAddress();
      },
      /answered 404/,
    ],
    [
      "an address that leads elsewhere",
      () => {
        world.idp.metadata = (response) => {
          response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
          response.end();
        };
        return atAddress();
      },
      /redirect/,
    ],
    [
      "an address that never answers",
      () => {
        world.idp.metadata = () => {};
        return atAddress();
      },
      /did not answer/,
    ],
    [
      "an address whose answer never ends",
      () => {
        world.idp.metadata = (response) => {
          response.writeHead(200);
          const write = () => {
            if (response.destroyed) return;
            if (response.write(Buffer.alloc(64 * 1024, 0x20))) setImmediate(write);
            else response.once("drain", write);
          };
          write();
        };
        return atAddress();
      },
      /sent more than/,
    ],
    [
      "an address that answers with a page",
      () => {
        answersWith("<html><body>Sign in</body></html>");
        return atAddress();
      },
      /describes no SAML 2.0 identity provider/,
    ],
    [
      "a cloud metadata address",
      () => atAddress("https://169.254.169.254/latest"),
      /operator does not let Novi reach/,
    ],
    ["plain http elsewhere", () => atAddress("http://login.example.com/m"), /starts with https/],
    ["a path on Novi's disk", () => atAddress("/etc/novi/metadata.xml"), /starts with https/],
    ["a file's address", () => atAddress("file:///etc/hosts"), /starts with https/],
    ["text that is no XML", () => pasted("our metadata"), /not SAML metadata/],
    [
      "metadata with a document type",
      () => pasted(`<!DOCTYPE m [<!ENTITY e SYSTEM "file:///etc/hosts">]>${metadataOf()}`),
      /not SAML metadata/,
    ],
    [
      "an application's metadata",
      () => pasted(metadataOf().replaceAll("IDPSSODescriptor", "SPSSODescriptor")),
      /describes no SAML 2.0 identity provider/,
    ],
    [
      "several providers' metadata",
      () => {
        const one = metadataOf().slice(metadataOf().indexOf("<md:EntityDescriptor"));
        return pasted(
          `<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata">${one}${one}</md:EntitiesDescriptor>`,
        );
      },
      /several identity providers/,
    ],
    [
      "a federation's metadata",
      () => pasted(`<a>${"<b></b>".repeat(11_000)}</a>`),
      /larger than Novi reads.*not a federation's/,
    ],
    [
      "metadata without a certificate",
      () => pasted(metadataOf({ keys: [] })),
      /holds no certificate/,
    ],
    [
      "metadata that offers forms alone",
      () => pasted(metadataOf().replaceAll("bindings:HTTP-Redirect", "bindings:HTTP-POST")),
      /HTTP redirect binding/,
    ],
    [
      "metadata whose sign-on address is plain http",
      () => pasted(metadataOf({ signOnUrl: "http://login.example.com/sso" })),
      /In this metadata: The sign-on address starts with https/,
    ],
    [
      "a sign-on address that runs a script",
      () => entered({ signOnUrl: "javascript:alert(1)" }),
      /sign-on address starts with https/,
    ],
    ["no issuer", () => entered({ issuer: " " }), /entity ID/],
    [
      "a certificate cut short",
      () => entered({ certificates: world.idp.key.certificate.slice(0, 400) }),
      /not a certificate Novi can read/,
    ],
  ];

  it.each(cases)("says what is wrong with %s", async (_name, settings, said) => {
    expect(await check(settings())).toMatch(said);
  });

  it("says what a certificate lacks", async () => {
    const short = samlKey(["rsa:1024"]);
    const curve = samlKey(["ec", "-pkeyopt", "ec_paramgen_curve:P-256"]);
    for (const key of [short, curve]) {
      expect(await check(entered({ certificates: key.certificate }))).toMatch(
        /RSA key of at least 2048 bits/,
      );
    }
  });

  it("takes nothing of a certificates field that is not certificates throughout", async () => {
    const { settings } = world.provider;
    const whole = world.idp.key.certificate;
    const lines = other.certificate.split("\n");
    // Each beside a certificate that reads, as one set up beside the next is.
    const beside: [name: string, text: string][] = [
      ["cut short", other.certificate.slice(0, 400)],
      ["without its first line", lines.slice(1).join("\n")],
      ["without its lines", other.base64],
      ["damaged inside", [...lines.slice(0, 3), ...lines.slice(5)].join("\n")],
      ["words", "The next one follows in March."],
    ];
    // Both in one block's base64, which reads as the first of them alone; and what is no base64 of one.
    const bytes = (...parts: Uint8Array[]) => Buffer.concat(parts).toString("base64");
    const [one, next] = [world.idp.key, other].map((key) => Buffer.from(key.base64, "base64"));
    if (!one || !next) throw new Error("No keys.");
    const within: [name: string, base64: string][] = [
      ["two in one block", bytes(one, next)],
      ["one and a piece of the next in one block", bytes(one, next.subarray(0, -100))],
      ["one and a few bytes more", bytes(one, Buffer.from("more"))],
      ["one and a line break's byte", bytes(one, Buffer.from("\n"))],
      ["one without its last byte", bytes(one.subarray(0, -1))],
      ["one and a character over", `${bytes(one).replace(/=+$/, "")}AAAAA`],
      // Decoding passes over it, so the bytes are the certificate's own.
      ["one with a sign among it that is no base64", bytes(one).replace(/^.{40}/, "$&*")],
      ["the text of one, encoded again", bytes(Buffer.from(whole))],
    ];
    const fields = [
      ...beside.flatMap(([name, text]) => [
        [name, `${whole}\n${text}`],
        [name, `${text}\n${whole}`],
      ]),
      ...within.flatMap(([name, base64]) => [
        [name, `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----`],
        [`${name}, bare`, base64],
      ]),
    ];
    for (const [name, certificates = ""] of fields) {
      expect(await check(entered({ certificates })), name).toMatch(/certificate/);
      const { status, body } = await world.admin.call(signInProviderRoutes.update, {
        params: { id: world.provider.id },
        body: { revision: world.provider.revision, settings: entered({ certificates }) },
      });
      expect([name, status]).toEqual([name, 400]);
      expect(body).toMatchObject({ error: { details: { field: "certificates" } } });
    }
    // Metadata is held to it too, which names each by itself.
    for (const [name, base64] of within) {
      const metadata = metadataOf({ keys: [{ ...world.idp.key, base64 }] });
      expect(await check(pasted(metadata)), name).toMatch(/In this metadata: .*certificate/);
      expect([name, (await create(pasted(metadata))).status]).toEqual([name, 400]);
    }
    const kept = await world.admin.ok(signInProviderRoutes.get, {
      params: { id: world.provider.id },
    });
    expect(kept.settings).toEqual(settings);
    expect(kept.revision).toBe(world.provider.revision);
  });

  it("says a private key does not belong here, and keeps it nowhere", async () => {
    const pem = other.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const { status, body } = await create(
      entered({ certificates: `${other.certificate}\n${pem}` }),
    );
    expect(status).toBe(400);
    expect(body).toMatchObject({
      error: {
        code: "invalid-request",
        message: expect.stringMatching(/holds a private key/),
        details: { field: "certificates" },
      },
    });
    const secret = pem.split("\n")[1] ?? "";
    expect(JSON.stringify([body, world.server.logs.lines])).not.toContain(secret);
  });

  it("names the field a refused setting was entered in", async () => {
    const fields: [FormValue, string][] = [
      [atAddress("nowhere"), "metadataUrl"],
      [pasted("<a/>"), "metadata"],
      [entered({ signOnUrl: "x" }), "signOnUrl"],
      [entered({ issuer: "x".repeat(1025) }), "issuer"],
      [entered({ emailAttribute: "x".repeat(300) }), "emailAttribute"],
    ];
    for (const [settings, field] of fields) {
      expect((await create(settings)).body).toMatchObject({ error: { details: { field } } });
    }
  });

  it("says that a provider wants signed requests, which Novi sends none of, and saves it", async () => {
    const wants = (value: string) =>
      metadataOf().replace(
        'WantAuthnRequestsSigned="false"',
        value === "" ? "" : `WantAuthnRequestsSigned="${value}"`,
      );
    for (const value of ["true", "1", " true "]) {
      expect(await check(pasted(wants(value))), value).toMatch(
        /asks for signed requests, which Novi does not send/,
      );
    }
    answersWith(wants("true"));
    expect(await check(atAddress())).toMatch(/asks for signed requests/);
    for (const value of ["false", "0", ""]) {
      expect(await check(pasted(wants(value))), value).toBeNull();
    }
    // A provider may publish it and still take unsigned ones from an application it is told to.
    expect((await create(pasted(wants("true")))).status).toBe(200);
  });

  it("holds a metadata address to the operator's host rules", async () => {
    const fenced = await createTestServer({
      env: {
        NOVI_SITE_URL: SITE,
        NOVI_SIGN_IN_LOOPBACK_HTTP: "true",
        NOVI_ALLOWED_HOSTS: "10.0.0.0/8",
      },
    });
    try {
      const admin = await fenced.setupAdmin();
      const asked = world.idp.requests.length;
      const answer = await admin.ok(signInProviderRoutes.check, {
        body: { type: "saml", settings: atAddress() },
      });
      expect(answer).toEqual({ ok: false, problem: expect.stringMatching(/NOVI_ALLOWED_HOSTS/) });
      expect(world.idp.requests).toHaveLength(asked);
    } finally {
      await fenced.stop();
    }
  });
});

describe("a Novi whose address is plain http", () => {
  const said = /only over https.*NOVI_SITE_URL/;

  it("is told so by Check, and turns on and tries no provider that posts its answer", async () => {
    const site = "http://bi.example.test";
    const plain = await createTestServer({ env: { NOVI_SITE_URL: site } });
    try {
      const admin = await plain.setupAdmin();
      const settings = entered({ signOnUrl: "https://login.example.test/sso" });
      expect(
        await admin.ok(signInProviderRoutes.check, { body: { type: "saml", settings } }),
      ).toEqual({ ok: false, problem: expect.stringMatching(said) });
      // It may be set up before the address is given its certificate.
      const added = await admin.ok(signInProviderRoutes.create, {
        body: {
          type: "saml",
          slug: "saml",
          name: "Acme",
          settings,
          admission: DEFAULT_ADMISSION,
        },
      });
      const params = { id: added.id };
      const refused = { error: { code: "conflict", message: expect.stringMatching(said) } };
      for (const answer of [
        await admin.call(signInProviderRoutes.setEnabled, { params, body: { enabled: true } }),
        await admin.call(signInProviderRoutes.startTrial, {
          params,
          body: { revision: added.revision },
        }),
      ]) {
        expect(answer.status).toBe(409);
        expect(answer.body).toMatchObject(refused);
      }
      const { enabled } = await admin.ok(signInProviderRoutes.get, { params });
      expect(enabled).toBe(false);

      // One turned on while the address was https sends nobody away who could not come back.
      await plain.services.db.execute(
        sql`update sign_in_providers set enabled = true where id = ${added.id}`,
      );
      const start = await plain.client().call(authRoutes.startProvider, { params, body: {} });
      expect(start).toMatchObject({ status: 404, body: { error: { code: "not-found" } } });

      // A provider that sends people back by a link is not held to it.
      const linked = await admin.ok(signInProviderRoutes.check, {
        body: { type: "oidc", settings: { issuer: "http://nowhere.example", clientId: "novi" } },
      });
      expect(linked).toMatchObject({ ok: false, problem: expect.not.stringMatching(said) });
    } finally {
      await plain.stop();
    }
  });

  it("is let through on this machine, where a provider on it signs people in", async () => {
    const local = await samlWorld({
      site: "http://127.0.0.1:3247",
      admission: { newPeople: "anyone" },
    });
    try {
      const settings = { source: "address", metadataUrl: local.idp.metadataUrl };
      expect(await check(settings, local)).toBeNull();
      const { signedIn, failed } = await local.signIn(
        samlPerson("local", { email: "local@example.com" }),
      );
      expect([signedIn, failed]).toEqual([true, null]);
    } finally {
      await local.stop();
    }
  });
});

describe("Novi's side", () => {
  it("is shown to copy, before the provider is added and after", async () => {
    const { kinds } = await world.admin.ok(signInProviderRoutes.kinds, {});
    expect(kinds.find((kind) => kind.type === "saml")?.registration).toEqual([
      {
        label: "Assertion consumer service address",
        value: `${SITE}/auth/saml-2/callback`,
      },
      { label: "Entity ID, and metadata address", value: `${SITE}/auth/saml-2/metadata` },
    ]);
    expect(world.provider.registration.map((one) => one.value)).toEqual([CALLBACK, ENTITY_ID]);
  });

  it("is a document at its address, which says no more than is shown", async () => {
    const stranger = world.browser();
    for (const slug of ["saml", "saml-2"]) {
      const { status, body } = await stranger.visit(`${SITE}/auth/${slug}/metadata`);
      expect(status).toBe(200);
      expect(body).toContain(`entityID="${SITE}/auth/${slug}/metadata"`);
      expect(body).toContain(`Location="${SITE}/auth/${slug}/callback"`);
      expect(body).toContain('WantAssertionsSigned="true"');
      expect(body).not.toContain("Acme");
    }
    expect((await stranger.visit(`${SITE}/auth/nothing/metadata`)).status).toBe(404);
  });
});

/** A browser holding an administrator's session. */
function browserOf(client: TestClient): Browser {
  const browser = world.browser();
  const [name = "", value = ""] = (client.cookie ?? "").split("=");
  browser.jar.set(name, { value, path: "/" });
  return browser;
}

/** Runs a trial to the page that would complete it. */
async function tryAs(who: SamlPerson, browser = browserOf(world.admin)) {
  world.idp.approveAs(who);
  const params = { id: world.provider.id };
  const { revision } = await world.admin.ok(signInProviderRoutes.get, { params });
  const { redirectUrl } = await browser.ok(signInProviderRoutes.startTrial, {
    params,
    body: { revision },
  });
  const { fields } = formIn((await browser.visit(redirectUrl)).body);
  const back = await browser.post(CALLBACK, fields);
  const url = new URL(back.location ?? "", SITE);
  return { browser, fields, url, response: decodeURIComponent(url.hash.replace(/^#trial=/, "")) };
}

const complete = (browser: Browser, response: string) =>
  browser.call(signInProviderRoutes.completeTrial, {
    params: { id: world.provider.id },
    body: { response },
  });

describe("a trial", () => {
  it("shows once what came back and what Novi would do, and signs no one in", async () => {
    const group = await makeGroup(world.admin, "Analysts");
    await world.change({
      groupMappings: [{ claim: "groups", value: "analysts", groupId: group }],
    });
    const who = samlPerson("tried", {
      email: "tried@example.com",
      displayName: "Tried Out",
      groups: ["analysts", "staff"],
    });
    const { browser, url, response, fields } = await tryAs(who);
    expect(url.pathname).toBe(`/admin/sign-in/${world.provider.id}`);
    // The answer itself is in no address: a browser's history keeps those.
    expect(url.href).not.toContain((fields.SAMLResponse ?? "").slice(0, 40));
    expect(response).toMatch(/^state=[A-Za-z0-9_-]{43}$/);
    const answer = await complete(browser, response);
    expect(answer.body).toMatchObject({
      status: "signed-in",
      identity: {
        subject: "tried",
        email: "tried@example.com",
        emailVerified: null,
        name: "Tried Out",
      },
      claims: [
        { name: "NameID", value: "tried" },
        { name: "displayName", value: "Tried Out" },
        { name: "email", value: "tried@example.com" },
        { name: "groups", value: ["analysts", "staff"] },
      ],
      decision: {
        admitted: true,
        account: { kind: "created", emailVerified: false },
        groups: [{ id: group, name: "Analysts" }],
      },
    });
    expect((await complete(browser, response)).body).toMatchObject({
      status: "failed",
      failure: "expired",
    });
    const rows = rowsOf(
      await world.server.services.db.execute(
        sql`select 1 from users where email = 'tried@example.com'`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("says in Novi's words what was wrong with an answer", async () => {
    world.idp.say = { audiences: [["https://other.example.test"]] };
    const { browser, response } = await tryAs(samlPerson("wrong", {}));
    expect((await complete(browser, response)).body).toEqual({
      status: "failed",
      failure: "invalid-response",
      problem: {
        name: "audience",
        words: expect.stringMatching(/entity ID is registered at the provider exactly/),
      },
    });
    world.idp.behave();
    const own = world.idp.key;
    world.idp.key = other;
    try {
      const signed = await tryAs(samlPerson("wrong", {}));
      expect((await complete(signed.browser, signed.response)).body).toMatchObject({
        problem: { name: "unknown-certificate", words: expect.stringMatching(/new one/) },
      });
    } finally {
      world.idp.key = own;
    }
  });

  it("warns where the provider sends several addresses, of which Novi takes the first", async () => {
    const warned = async (email: string | string[]) => {
      const { browser, response } = await tryAs(samlPerson("addressed", { email }));
      const { body } = await complete(browser, response);
      expect(body).toMatchObject({ status: "signed-in" });
      const { identity, warnings } = body as {
        identity: { email: string };
        warnings: { name: string; words: string }[];
      };
      return { email: identity.email, warnings };
    };
    expect(await warned(["one@example.com", "two@example.com"])).toEqual({
      email: "one@example.com",
      warnings: [
        {
          name: "several-addresses",
          words: expect.stringMatching(/more than one email address.*takes the first/),
        },
      ],
    });
    for (const same of ["one@example.com", ["one@example.com", "One@Example.com", ""]]) {
      expect(await warned(same)).toEqual({ email: "one@example.com", warnings: [] });
    }
  });

  it("is completed by no one but the administrator who ran it", async () => {
    const another = await world.server.addUser(world.admin, {
      email: "second.admin@example.com",
      name: "Second Admin",
      groupIds: [ADMIN_GROUP_ID],
    });
    const { browser, response } = await tryAs(samlPerson("mine", { email: "mine@example.com" }));
    expect((await complete(browserOf(another), response)).body).toMatchObject({
      status: "failed",
      failure: "expired",
    });
    expect((await complete(browser, response)).body).toMatchObject({ status: "signed-in" });
  });
});

describe("who may see and change it", () => {
  const settings = () => entered();
  const calls: [name: string, (client: Browser) => Promise<{ status: number; body: unknown }>][] = [
    ["kinds", (client) => client.call(signInProviderRoutes.kinds, {})],
    [
      "check",
      (client) =>
        client.call(signInProviderRoutes.check, { body: { type: "saml", settings: settings() } }),
    ],
    [
      "create",
      (client) =>
        client.call(signInProviderRoutes.create, {
          body: {
            type: "saml",
            slug: `access-${++made}`,
            name: "Made in a test",
            settings: settings(),
            admission: DEFAULT_ADMISSION,
          },
        }),
    ],
    [
      "get",
      (client) => client.call(signInProviderRoutes.get, { params: { id: world.provider.id } }),
    ],
    [
      "update",
      (client) =>
        client.call(signInProviderRoutes.update, {
          params: { id: world.provider.id },
          body: { revision: 1_000_000, settings: settings() },
        }),
    ],
    [
      "start a trial",
      (client) =>
        client.call(signInProviderRoutes.startTrial, {
          params: { id: world.provider.id },
          body: { revision: 1_000_000 },
        }),
    ],
    [
      "complete a trial",
      (client) =>
        client.call(signInProviderRoutes.completeTrial, {
          params: { id: world.provider.id },
          body: { response: "state=nothing" },
        }),
    ],
  ];
  let person: TestClient;
  beforeAll(async () => {
    person = await world.server.addUser(world.admin, {
      email: "plain@example.com",
      name: "Plain",
    });
  });

  it.each(calls)("%s", async (name, call) => {
    const codeOf = (answer: { body: unknown }) =>
      (answer.body as { error?: { code: string } }).error?.code ?? "allowed";
    expect(codeOf(await call(world.browser()))).toBe("unauthenticated");
    expect(codeOf(await call(browserOf(person)))).toBe("forbidden");
    expect(codeOf(await call(browserOf(world.admin)))).toBe(
      // At a revision that is not the saved one.
      name === "update" || name === "start a trial" ? "conflict" : "allowed",
    );
  });
});

describe("a provider removed", () => {
  it("signs no one in, not even with an answer to a request made before", async () => {
    const { body } = await create(entered());
    const { id, slug, registration } = body as SignInProvider;
    const [callback = "", entityId = ""] = registration.map((one) => one.value);
    world.idp.applications.push({ entityId, callback });
    await world.admin.ok(signInProviderRoutes.setEnabled, {
      params: { id },
      body: { enabled: true },
    });
    const browser = world.browser();
    const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
      params: { id },
      body: {},
    });
    const { xml, relayState } = world.idp.answer(
      samlPerson("late", { email: "late@example.com" }),
      readAsked(redirectUrl),
    );
    await world.admin.ok(signInProviderRoutes.delete, { params: { id } });
    const visit = await browser.post(`${SITE}/auth/${slug}/callback`, {
      SAMLResponse: encodeResponse(xml),
      RelayState: relayState ?? "",
    });
    expect(visit.location).toMatch(/failed=unavailable/);
    expect(browser.cookies("__Host-novi_session")).toEqual([]);
  });
});

describe("what a sign-in writes", () => {
  it("holds nothing of an answer: no assertion, signature, or attribute", async () => {
    const watched = await samlWorld({
      admission: { newPeople: "anyone" },
      settings: { startsThere: true },
    });
    try {
      const marker = "attribute-value-7f3a91";
      const who = samlPerson("leak-subject-1", {
        email: "leak.check@example.com",
        displayName: "Leak Check",
        badge: marker,
        groups: [`${marker}-group`],
      });
      expect((await watched.signIn(who)).failed).toBeNull();
      expect((await watched.signInFromThere(who)).failed).toBeNull();
      const wrong: (() => void)[] = [
        () => {
          watched.idp.signs = "none";
        },
        () => {
          watched.idp.say = { audiences: [[marker]] };
        },
        () => {
          watched.idp.say = { status: ["urn:oasis:names:tc:SAML:2.0:status:Responder", marker] };
        },
        () => {
          watched.idp.tamper = (xml) => xml.replace(marker, `${marker}-edited`);
        },
        () => {
          watched.idp.tamper = (xml) => xml.replace("</saml:Assertion>", "");
        },
        () => {
          watched.idp.tamper = (xml) => `<!DOCTYPE r [<!ENTITY e "${marker}">]>${xml}`;
        },
        () => {
          watched.idp.key = other;
        },
      ];
      for (const misbehave of wrong) {
        misbehave();
        expect((await watched.signIn(who)).failed).not.toBeNull();
        expect((await watched.signInFromThere(who)).failed).not.toBeNull();
        watched.idp.behave();
      }

      const db = watched.server.services.db;
      const written = JSON.stringify({
        logs: watched.server.logs.lines,
        audit: rowsOf(await db.execute(sql`select * from audit_events`)),
        attempts: rowsOf(await db.execute(sql`select * from sign_in_transactions`)),
        answers: rowsOf(await db.execute(sql`select * from sign_in_answers`)),
        limits: rowsOf(await db.execute(sql`select * from rate_limits`)),
      });
      const pieces = watched.idp.issued.flatMap((xml) => [
        ...[...xml.matchAll(/ ID="([^"]+)"/g)].map((match) => match[1] ?? ""),
        ...[...xml.matchAll(/<ds:(?:SignatureValue|DigestValue)>([^<]+)</g)].map(
          (match) => match[1] ?? "",
        ),
      ]);
      expect(pieces.length).toBeGreaterThan(40);
      const forbidden = [
        ...pieces,
        marker,
        "leak-subject-1",
        "leak.check@example.com",
        "Leak Check",
        "saml:Assertion",
        "BEGIN CERTIFICATE",
      ];
      for (const text of forbidden) expect(written).not.toContain(text);
    } finally {
      await watched.stop();
    }
  });

  it("keeps a trial's answer sealed until it is completed, and then not at all", async () => {
    const { browser, response, fields } = await tryAs(
      samlPerson("sealed", { email: "sealed@example.com" }),
    );
    const kept = async () =>
      JSON.stringify(
        rowsOf(
          await world.server.services.db.execute(
            sql`select answer from sign_in_transactions where answer is not null`,
          ),
        ),
      );
    const before = await kept();
    expect(before).toMatch(/"answer":"[^"]{100,}"/);
    expect(before).not.toContain((fields.SAMLResponse ?? "").slice(0, 60));
    expect(before).not.toContain("SAMLResponse");
    await complete(browser, response);
    expect(await kept()).toBe("[]");
  });
});
