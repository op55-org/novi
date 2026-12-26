import {
  type AdmissionInput,
  type AttributeMapping,
  authRoutes,
  DEFAULT_ADMISSION,
  type GroupMapping,
  type SignInProvider,
  signInProviderRoutes,
} from "@novi/core";
import type { NoviApp } from "../../src/app.ts";
import type { DatabaseHandle } from "../../src/db/database.ts";
import type { EngineDefinition } from "../../src/engines.ts";
import { createOidcProvider, type OidcOptions } from "../../src/identity/oidc/provider.ts";
import { createSignInRegistry, passwordProvider } from "../../src/identity/providers.ts";
import { Browser } from "./browser.ts";
import { startTestProvider, type TestPerson, type TestProvider } from "./oidc-provider.ts";
import { createTestServer, ORIGIN, TestClient, type TestServer } from "./server.ts";

/**
 * A Novi server with one OpenID Connect provider set up through the admin
 * routes against the test provider, and a way to sign in through it as a
 * browser does.
 */

export const CLIENT_ID = "novi-client";
export const CLIENT_SECRET = "a client secret of the test provider";

export const person = (sub: string, claims: Record<string, unknown>): TestPerson => ({
  sub,
  claims,
});

export interface SsoWorld {
  server: TestServer;
  admin: TestClient;
  idp: TestProvider;
  provider: SignInProvider;
  /**
   * Signs in through the provider as `who`; where the browser ends, and the
   * failure it was told of (`answered <status>` when it ended on no page).
   */
  signIn(
    who: TestPerson,
    options?: { browser?: Browser; next?: string },
  ): Promise<{ browser: Browser; url: URL; failed: string | null; status: number }>;
  /** Changes the provider through the admin routes, as its page does. */
  change(changes: {
    admission?: AdmissionInput;
    groupMappings?: GroupMapping[];
    attributeMappings?: AttributeMapping[];
    settings?: Record<string, string | null>;
    sessionHours?: number;
  }): Promise<SignInProvider>;
  stop(): Promise<void>;
}

export async function ssoWorld(
  options: {
    admission?: Partial<AdmissionInput>;
    groupMappings?: GroupMapping[];
    attributeMappings?: AttributeMapping[];
    /** Null for a public client. */
    clientSecret?: string | null;
    oidc?: OidcOptions;
    env?: Record<string, string>;
    /** The callback addresses the test provider takes; Novi's at the test origin when absent. */
    redirectUris?: string[];
    engines?: readonly EngineDefinition[];
    /** The application database; a PGlite of its own when absent. */
    database?: DatabaseHandle;
  } = {},
): Promise<SsoWorld> {
  const registry = createSignInRegistry();
  registry.register(passwordProvider);
  registry.register(
    createOidcProvider({
      timeoutMs: 1500,
      maxBytes: 256 * 1024,
      discoveryTtlMs: 0,
      ...options.oidc,
    }),
  );
  const server = await createTestServer({
    env: { NOVI_SIGN_IN_LOOPBACK_HTTP: "true", ...options.env },
    signIn: registry,
    ...(options.engines ? { engines: options.engines } : {}),
    ...(options.database ? { database: options.database } : {}),
  });
  const admin = await server.setupAdmin();
  const secret = options.clientSecret === undefined ? CLIENT_SECRET : options.clientSecret;
  const idp = await startTestProvider({
    clients: [
      {
        clientId: CLIENT_ID,
        clientSecret: secret,
        redirectUris: options.redirectUris ?? [`${ORIGIN}/auth/oidc/callback`],
      },
    ],
  });
  const { kinds } = await admin.ok(signInProviderRoutes.kinds, {});
  const kind = kinds.find((each) => each.type === "oidc");
  if (!kind) throw new Error("No OpenID Connect kind.");
  let provider = await admin.ok(signInProviderRoutes.create, {
    body: {
      type: "oidc",
      slug: kind.slug,
      name: "Acme",
      settings: {
        issuer: idp.issuer,
        clientId: CLIENT_ID,
        ...(secret === null ? {} : { clientSecret: secret }),
      },
      admission: { ...DEFAULT_ADMISSION, ...options.admission },
      groupMappings: options.groupMappings ?? [],
      attributeMappings: options.attributeMappings ?? [],
    },
  });
  provider = await admin.ok(signInProviderRoutes.setEnabled, {
    params: { id: provider.id },
    body: { enabled: true },
  });
  const world: SsoWorld = {
    server,
    admin,
    idp,
    provider,
    async signIn(who, signInOptions = {}) {
      const browser = signInOptions.browser ?? new Browser(server);
      idp.approveAs(who);
      const start = await browser.call(authRoutes.startProvider, {
        params: { id: world.provider.id },
        body: signInOptions.next === undefined ? {} : { next: signInOptions.next },
      });
      if (start.status !== 200) {
        return { browser, url: new URL(ORIGIN), failed: "start", status: start.status };
      }
      const { redirectUrl } = start.body as { redirectUrl: string };
      const end = await browser.follow(redirectUrl);
      const url = new URL(end.url);
      // A sign-in that went through ends in the callback's redirect to a page; any other answer
      // (an error, a page of the provider's) did not, even with no failure in the address.
      const failed =
        url.searchParams.get("failed") ?? (end.status === 303 ? null : `answered ${end.status}`);
      return { browser, url, failed, status: end.status };
    },
    async change(changes) {
      const current = await admin.ok(signInProviderRoutes.get, {
        params: { id: world.provider.id },
      });
      world.provider = await admin.ok(signInProviderRoutes.update, {
        params: { id: world.provider.id },
        body: { revision: current.revision, ...changes },
      });
      return world.provider;
    },
    async stop() {
      await idp.close();
      await server.stop();
    },
  };
  return world;
}

/** A client of the person a browser signed in, for helpers that take one. */
export function clientOf(server: Pick<NoviApp, "app">, browser: Browser): TestClient {
  const client = new TestClient(server);
  const name = browser.cookies("novi_session")[0];
  const cookie = name === undefined ? undefined : browser.jar.get(name);
  client.cookie = cookie === undefined ? null : `${name}=${cookie.value}`;
  return client;
}
