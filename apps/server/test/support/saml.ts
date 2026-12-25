import {
  type AdmissionInput,
  authRoutes,
  DEFAULT_ADMISSION,
  type FormValue,
  type GroupMapping,
  type SignInFailure,
  type SignInProvider,
  signInProviderRoutes,
} from "@novi/core";
import type { DatabaseHandle } from "../../src/db/database.ts";
import {
  createSignInRegistry,
  passwordProvider,
  type RedirectProvider,
} from "../../src/identity/providers.ts";
import { createSamlProvider, type SamlOptions } from "../../src/identity/saml/provider.ts";
import { Browser, type Visit } from "./browser.ts";
import { type SamlPerson, type SamlTestProvider, startSamlProvider } from "./saml-provider.ts";
import { type Asked, asText, encodeResponse, readAsked } from "./saml-xml.ts";
import { createTestServer, type TestClient, type TestServer } from "./server.ts";

/**
 * A Novi server, at an https address unless told otherwise, with one SAML
 * provider set up through the admin routes against the test provider, and
 * the ways a browser, or someone who holds a response, comes to its
 * callback.
 */

export const SITE = "https://bi.example.test";
export const CALLBACK = `${SITE}/auth/saml/callback`;
export const ENTITY_ID = `${SITE}/auth/saml/metadata`;

/** Where a callback sent the browser. */
export interface Landing {
  browser: Browser;
  /** The page it leads to; Novi's own address when it led nowhere. */
  url: URL;
  /** The failure the page tells of, `answered <status>` for an answer that is no redirect, or null. */
  failed: SignInFailure | string | null;
  /** The check that refused it, as the log names it. */
  problem: string | null;
  /** Whether the browser holds a session of Novi's. */
  signedIn: boolean;
}

/** A sign-in begun: its browser, and what Novi asks the provider. */
export interface Started {
  browser: Browser;
  redirectUrl: string;
  asked: Asked;
}

export interface SamlWorld {
  /** Where Novi is, and its callback there. */
  site: string;
  callback: string;
  server: TestServer;
  admin: TestClient;
  idp: SamlTestProvider;
  provider: SignInProvider;
  /** A browser at an address of its own, so the limits by address count each alone. */
  browser(server?: TestServer): Browser;
  start(options?: { browser?: Browser; next?: string }): Promise<Started>;
  /** Has `browser` post `xml` to the callback. */
  post(browser: Browser, xml: string, relayState: string | null): Promise<Landing>;
  /** Where a page the provider answered with, which posts a form, takes the browser. */
  submit(browser: Browser, page: Visit): Promise<Landing>;
  /** A whole sign-in at the provider as `who`, started at Novi. */
  signIn(who: SamlPerson, options?: { browser?: Browser; next?: string }): Promise<Landing>;
  /** A whole sign-in started at the provider. */
  signInFromThere(who: SamlPerson, options?: { browser?: Browser }): Promise<Landing>;
  /** Another server on the same database, by a pool of its own where one is given. Stopped with this one. */
  another(database?: DatabaseHandle): Promise<TestServer>;
  /** Changes the provider through the admin routes, as its page does. */
  change(changes: {
    /** Over the rules a new provider starts with. */
    admission?: Partial<AdmissionInput>;
    groupMappings?: GroupMapping[];
    settings?: FormValue;
    sessionHours?: number;
  }): Promise<SignInProvider>;
  stop(): Promise<void>;
}

/** The fields and the address of the form in `page`. */
export function formIn(page: string): { action: string; fields: Record<string, string> } {
  const action = /<form method="post" action="([^"]*)"/.exec(page)?.[1];
  if (action === undefined) throw new Error("The page posts nothing.");
  const fields: Record<string, string> = {};
  for (const [, name = "", value = ""] of page.matchAll(/name="([^"]*)" value="([^"]*)"/g)) {
    fields[name] = asText(value);
  }
  return { action: asText(action), fields };
}

export const samlPerson = (
  nameId: string,
  attributes: SamlPerson["attributes"] = {},
): SamlPerson => ({ nameId, attributes });

let addresses = 0;

export async function samlWorld(
  options: {
    admission?: Partial<AdmissionInput>;
    groupMappings?: GroupMapping[];
    /** Settings beside where the provider's own come from. */
    settings?: FormValue;
    saml?: SamlOptions;
    /** The kind as the server has it, for a test that stands between it and the shared code. */
    kind?: (saml: RedirectProvider) => RedirectProvider;
    /** Where Novi is, when not at `SITE`. */
    site?: string;
    env?: Record<string, string>;
    database?: DatabaseHandle;
  } = {},
): Promise<SamlWorld> {
  const { site = SITE, kind = (saml) => saml } = options;
  const callback = `${site}/auth/saml/callback`;
  const serve = (database?: DatabaseHandle): Promise<TestServer> => {
    const registry = createSignInRegistry();
    registry.register(passwordProvider);
    registry.register(kind(createSamlProvider({ timeoutMs: 1500, ...options.saml })));
    return createTestServer({
      env: { NOVI_SITE_URL: site, NOVI_SIGN_IN_LOOPBACK_HTTP: "true", ...options.env },
      signIn: registry,
      ...(database ? { database } : {}),
    });
  };
  const server = await serve(options.database);
  const others: TestServer[] = [];
  const admin = await server.setupAdmin();
  const idp = await startSamlProvider({
    applications: [{ entityId: `${site}/auth/saml/metadata`, callback }],
  });
  const created = await admin.ok(signInProviderRoutes.create, {
    body: {
      type: "saml",
      slug: "saml",
      name: "Acme",
      settings: { source: "address", metadataUrl: idp.metadataUrl, ...options.settings },
      admission: { ...DEFAULT_ADMISSION, ...options.admission },
      groupMappings: options.groupMappings ?? [],
      attributeMappings: [],
    },
  });
  const provider = await admin.ok(signInProviderRoutes.setEnabled, {
    params: { id: created.id },
    body: { enabled: true },
  });

  const landing = (browser: Browser, visit: Visit, logged: number): Landing => {
    const url = new URL(visit.location ?? "/", site);
    const said = server.logs.lines
      .slice(logged)
      .find((line) => String(line.msg).startsWith("A sign-in through a provider"));
    const problem = said?.problem;
    return {
      browser,
      url,
      failed:
        url.searchParams.get("failed") ??
        url.searchParams.get("trial-failed") ??
        (visit.status === 303 ? null : `answered ${visit.status}`),
      problem: typeof problem === "string" ? problem : null,
      signedIn: [...browser.jar.keys()].some((name) => /^(?:__Host-)?novi_session$/.test(name)),
    };
  };

  const world: SamlWorld = {
    site,
    callback,
    server,
    admin,
    idp,
    provider,
    browser: (on = server) => {
      const n = ++addresses;
      return new Browser(on, { origin: site, ip: `198.18.${n >> 8}.${n & 255}` });
    },
    async start({ browser = world.browser(), next } = {}) {
      const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
        params: { id: world.provider.id },
        body: next === undefined ? {} : { next },
      });
      return { browser, redirectUrl, asked: readAsked(redirectUrl) };
    },
    async post(browser, xml, relayState) {
      const logged = server.logs.lines.length;
      const visit = await browser.post(callback, {
        SAMLResponse: encodeResponse(xml),
        ...(relayState === null ? {} : { RelayState: relayState }),
      });
      return landing(browser, visit, logged);
    },
    async submit(browser, page) {
      const { action, fields } = formIn(page.body);
      const logged = server.logs.lines.length;
      const visit = await browser.post(action, fields, { from: new URL(idp.issuer).origin });
      return landing(browser, visit, logged);
    },
    async signIn(who, signInOptions = {}) {
      idp.approveAs(who);
      const { browser, redirectUrl } = await world.start(signInOptions);
      return world.submit(browser, await browser.visit(redirectUrl));
    },
    async signInFromThere(who, { browser = world.browser() } = {}) {
      idp.approveAs(who);
      return world.submit(browser, await browser.visit(idp.startUrl));
    },
    async another(database = server.database) {
      const other = await serve(database);
      others.push(other);
      return other;
    },
    async change({ admission, ...changes }) {
      const current = await admin.ok(signInProviderRoutes.get, {
        params: { id: world.provider.id },
      });
      world.provider = await admin.ok(signInProviderRoutes.update, {
        params: { id: world.provider.id },
        body: {
          revision: current.revision,
          ...(admission ? { admission: { ...DEFAULT_ADMISSION, ...admission } } : {}),
          ...changes,
        },
      });
      return world.provider;
    },
    async stop() {
      await idp.close();
      for (const other of others) {
        // One on this server's own handle leaves it to this server to close.
        await (other.database === server.database ? other.close() : other.stop());
      }
      await server.stop();
    },
  };
  return world;
}
