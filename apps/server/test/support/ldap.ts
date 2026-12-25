import {
  type AdmissionInput,
  type AttributeMapping,
  authRoutes,
  DEFAULT_ADMISSION,
  type FormValue,
  type GroupMapping,
  type SignInProvider,
  signInProviderRoutes,
  type TrialAnswer,
} from "@novi/core";
import { createLdapProvider, type LdapOptions } from "../../src/identity/ldap/provider.ts";
import { createSignInRegistry, passwordProvider } from "../../src/identity/providers.ts";
import { Browser } from "./browser.ts";
import {
  type DirectoryEntry,
  type DirectoryOptions,
  startTestDirectory,
  type TestDirectory,
} from "./ldap-directory.ts";
import { createTestServer, type TestClient, type TestServer } from "./server.ts";

/**
 * A Novi server with one directory set up through the admin routes against
 * the stand-in, and a way to sign in with a name and password as the
 * sign-in page does.
 */

export const BASE = "dc=example,dc=com";
export const PEOPLE = `ou=people,${BASE}`;
export const GROUPS = `ou=groups,${BASE}`;
export const SERVICE = { dn: `cn=novi,ou=services,${BASE}`, password: "the service's own secret" };

/** Someone in the directory, by their user name. */
export function entryOf(
  uid: string,
  password: string,
  attributes: DirectoryEntry["attributes"] = {},
): DirectoryEntry {
  return {
    dn: `uid=${uid},${PEOPLE}`,
    password,
    attributes: {
      objectClass: ["person", "inetOrgPerson"],
      uid: [uid],
      cn: [`${uid} of the directory`],
      mail: [`${uid}@example.com`],
      entryUUID: [`id-of-${uid}`],
      ...attributes,
    },
  };
}

/** A group of the directory, listing its members by distinguished name. */
export function groupOf(name: string, members: string[], memberOf: string[] = []): DirectoryEntry {
  return {
    dn: `cn=${name},${GROUPS}`,
    attributes: {
      objectClass: ["groupOfNames"],
      cn: [name],
      member: members,
      ...(memberOf.length > 0 ? { memberOf } : {}),
    },
  };
}

/** The places searches start, which are entries themselves. */
export const PLACES: DirectoryEntry[] = [
  { dn: BASE, attributes: { objectClass: ["domain"] } },
  { dn: PEOPLE, attributes: { objectClass: ["organizationalUnit"] } },
  { dn: GROUPS, attributes: { objectClass: ["organizationalUnit"] } },
];

export interface LdapWorld {
  server: TestServer;
  admin: TestClient;
  directory: TestDirectory;
  provider: SignInProvider;
  /** Signs in with a name and password; the answer, and the browser it came to. */
  signIn(
    name: string,
    password: string,
    browser?: Browser,
  ): Promise<{ browser: Browser; status: number; code: string | null; message: string | null }>;
  /** Tries it as an administrator does: what the directory said, and what Novi would do. */
  try(name: string, password: string): Promise<TrialAnswer>;
  /** Changes the provider through the admin routes, as its page does. */
  change(changes: {
    admission?: AdmissionInput;
    groupMappings?: GroupMapping[];
    attributeMappings?: AttributeMapping[];
    settings?: FormValue;
  }): Promise<SignInProvider>;
  stop(): Promise<void>;
}

/** The settings that reach a stand-in, with `more` over them. */
export const settingsFor = (directory: TestDirectory, more: FormValue = {}): FormValue => ({
  host: "127.0.0.1",
  port: directory.port,
  security: "plain",
  bindAs: "account",
  bindDn: SERVICE.dn,
  bindPassword: SERVICE.password,
  base: PEOPLE,
  ...more,
});

/** An address of its own for each browser, so that no test uses up another's attempts. */
let addresses = 0;
export const ownAddress = () => {
  addresses++;
  return `198.18.${addresses >> 8}.${addresses & 255}`;
};

export async function ldapWorld(options: {
  entries: DirectoryEntry[];
  directory?: Omit<Partial<DirectoryOptions>, "entries">;
  settings?: FormValue;
  admission?: Partial<AdmissionInput>;
  groupMappings?: GroupMapping[];
  attributeMappings?: AttributeMapping[];
  ldap?: LdapOptions;
  env?: Record<string, string>;
}): Promise<LdapWorld> {
  const registry = createSignInRegistry();
  registry.register(passwordProvider);
  registry.register(
    createLdapProvider({
      timeoutMs: 1500,
      maxBytes: 256 * 1024,
      // Refusals answered at once, where the time they take is not what is tested.
      refusalTakesMs: 1,
      ...options.ldap,
    }),
  );
  const directory = await startTestDirectory({
    service: SERVICE,
    ...options.directory,
    entries: [...PLACES, ...options.entries],
  });
  const server = await createTestServer({
    signIn: registry,
    ...(options.env ? { env: options.env } : {}),
  });
  const admin = await server.setupAdmin();
  let provider = await admin.ok(signInProviderRoutes.create, {
    body: {
      type: "ldap",
      slug: "ldap",
      name: "Acme",
      settings: settingsFor(directory, options.settings),
      admission: { ...DEFAULT_ADMISSION, newPeople: "anyone", ...options.admission },
      groupMappings: options.groupMappings ?? [],
      attributeMappings: options.attributeMappings ?? [],
    },
  });
  provider = await admin.ok(signInProviderRoutes.setEnabled, {
    params: { id: provider.id },
    body: { enabled: true },
  });
  const world: LdapWorld = {
    server,
    admin,
    directory,
    provider,
    async signIn(name, password, browser = new Browser(server, { ip: ownAddress() })) {
      const answer = await browser.call(authRoutes.signInThrough, {
        params: { id: world.provider.id },
        body: { name, password },
      });
      const error = (answer.body as { error?: { code: string; message: string } }).error;
      return {
        browser,
        status: answer.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
      };
    },
    try: (name, password) =>
      admin.ok(signInProviderRoutes.tryHere, {
        params: { id: world.provider.id },
        body: { revision: world.provider.revision, name, password },
      }),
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
      await server.stop();
      await directory.close();
    },
  };
  return world;
}
