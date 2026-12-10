import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type FormValue, isNoviError, NoviError } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  azureDevOpsBoards,
  checkScope,
  createConnectContext,
  createServiceFetch,
  createSyncedKindRegistry,
  errorWithoutSecrets,
  type SyncedContext,
  type SyncedKind,
  syncedDriver,
} from "../src/index.ts";
import { Feed, feedKind } from "./support/feed-kind.ts";
import { closeNetwork, refused, throughFetch } from "./support/no-network.ts";

/**
 * What the machinery holds every kind of synced source to, whatever the
 * kind does: its scope follows its form, and it reaches the network only
 * through the context's fetch.
 */

/** The test kind with one more setting, which its scope reads or not as `scoped` says. */
function withRegion(scoped: boolean, unscoped?: string[]): SyncedKind {
  const kind = feedKind(new Feed());
  return {
    ...kind,
    form: {
      sections: [
        {
          controls: [
            ...(kind.form.sections[0]?.controls ?? []),
            {
              key: "region",
              kind: "choice",
              label: "Region",
              options: [
                { value: "eu", label: "Europe" },
                { value: "us", label: "United States" },
              ],
              default: "eu",
            },
          ],
        },
      ],
    },
    scope: (config: FormValue) => ({
      account: config.account ?? null,
      ...(scoped ? { region: config.region ?? null } : {}),
    }),
    ...(unscoped ? { unscoped } : {}),
  };
}

describe("a kind's scope", () => {
  it("is refused when it leaves out a setting that changes what is read", () => {
    const forgetful = withRegion(false);
    const said = /The feed kind's scope does not change with "region"/;
    expect(() => checkScope(forgetful)).toThrow(said);
    expect(() => syncedDriver(forgetful)).toThrow(said);
    expect(() => createSyncedKindRegistry([forgetful])).toThrow(said);
    expect(() => syncedDriver(withRegion(true))).not.toThrow();
  });

  it("may leave out a setting it names as changing nothing read, but never a secret", () => {
    expect(() => checkScope(withRegion(false, ["region"]))).not.toThrow();
    expect(() => checkScope(withRegion(false, ["token"]))).toThrow(
      /names the secret "token" as unscoped/,
    );
    expect(() => checkScope(withRegion(false, ["zone"]))).toThrow(
      /names "zone" as unscoped, which its form does not have/,
    );
  });

  it("is refused when it changes with a secret, which would start the copy over for a new token", () => {
    const kind = feedKind(new Feed());
    const leaky: SyncedKind = {
      ...kind,
      scope: (config) => ({ account: config.account ?? null, token: config.token ?? null }),
    };
    expect(() => checkScope(leaky)).toThrow(/scope changes with the secret "token"/);
  });

  it("is tried where the form shows a setting: Azure DevOps Server's address is in its scope", () => {
    const kind = azureDevOpsBoards();
    expect(() => checkScope(kind)).not.toThrow();
    // The server's address is shown only for Azure DevOps Server: a scope that forgets it is caught there.
    const forgetful: SyncedKind = {
      ...kind,
      scope: (config) => kind.scope({ ...config, serverUrl: "https://one.example.com/tfs" }),
    };
    expect(() => checkScope(forgetful)).toThrow(/does not change with "serverUrl"/);
  });

  it("follows a setting the form shows only under two others", () => {
    const kind = feedKind(new Feed());
    const nested = (scoped: boolean): SyncedKind => ({
      ...kind,
      form: {
        sections: [
          {
            controls: [
              ...(kind.form.sections[0]?.controls ?? []),
              {
                key: "where",
                kind: "choice",
                label: "Where",
                options: [
                  { value: "cloud", label: "Cloud" },
                  { value: "server", label: "Server" },
                ],
              },
              {
                key: "signIn",
                kind: "choice",
                label: "Sign in",
                visibleWhen: { key: "where", in: ["server"] },
                options: [
                  { value: "basic", label: "Basic" },
                  { value: "kerberos", label: "Kerberos" },
                ],
              },
              {
                key: "realm",
                kind: "text",
                label: "Realm",
                visibleWhen: { key: "signIn", in: ["kerberos"] },
              },
            ],
          },
        ],
      },
      unscoped: ["signIn"],
      scope: (config) => ({
        account: config.account ?? null,
        where: config.where ?? null,
        // The realm decides the server's directory, read only with Kerberos on a server.
        realm:
          scoped && config.where === "server" && config.signIn === "kerberos"
            ? (config.realm ?? null)
            : null,
      }),
    });
    expect(() => checkScope(nested(true))).not.toThrow();
    expect(() => checkScope(nested(false))).toThrow(/does not change with "realm"/);
  });
});

describe("a kind's network", () => {
  let server: Server;
  let origin = "";
  let openAgain: () => void;
  beforeAll(async () => {
    server = createServer((_, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("answered");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    openAgain = closeNetwork();
  });
  afterAll(async () => {
    openAgain();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const context = (): SyncedContext =>
    throughFetch({
      fetch: createServiceFetch(createConnectContext({ allowedHosts: ["127.0.0.1"] }), {
        loopbackHttp: "any",
      }),
    });

  /** A kind whose test reaches the service by `reach`. */
  function reaching(reach: (context: SyncedContext) => Promise<string>): SyncedKind {
    const kind = feedKind(new Feed());
    return {
      ...kind,
      async connect(config, given) {
        const connection = await kind.connect(config, given);
        return { ...connection, test: async () => ({ version: await reach(given) }) };
      },
    };
  }

  const signal = () => new AbortController().signal;
  const config = { account: "a", token: "right" };

  it("is reached through the context's fetch", async () => {
    const kind = reaching(
      async (given) => (await given.fetch(`${origin}/`, { signal: signal() })).text,
    );
    const connection = await kind.connect(config, context());
    expect(await connection.test(signal())).toEqual({ version: "answered" });
  });

  it("is closed to a kind that opens a connection of its own, in its tests as on a server without it", async () => {
    const own = [
      reaching(async () => (await globalThis.fetch(`${origin}/`)).text()),
      reaching(
        () =>
          new Promise((resolve, reject) => {
            const sent = httpRequest(`${origin}/`, (answer) => resolve(String(answer.statusCode)));
            sent.on("error", reject);
            sent.end();
          }),
      ),
    ];
    for (const kind of own) {
      const before = refused.length;
      const connection = await kind.connect(config, context());
      await expect(connection.test(signal())).rejects.toThrow(
        /outside context\.fetch|fetch failed/,
      );
      expect(refused.length).toBe(before + 1);
    }
  });
});

describe("a kind's errors", () => {
  const token = "pat-Abc+/123=xyz";
  const config = { account: "a", token };
  const echoes = [
    `the token ${token} was refused`,
    `GET /items?token=${encodeURIComponent(token)} failed`,
    `Authorization: Basic ${Buffer.from(`:${token}`).toString("base64")}`,
  ];

  /** The synced engine over a kind whose test (or connect) throws what `fail` makes. */
  async function testing(fail: () => Error, at: "connect" | "test" = "test") {
    const kind = feedKind(new Feed());
    const echoing: SyncedKind = {
      ...kind,
      async connect(given, context) {
        if (at === "connect") throw fail();
        const connection = await kind.connect(given, context);
        return {
          ...connection,
          test: async () => {
            throw fail();
          },
        };
      },
    };
    const source = await syncedDriver(echoing).connect(config, {
      ...createConnectContext(),
      synced: { copy: null, service: { fetch: () => Promise.reject(new Error("no network")) } },
    });
    return source.test().then(
      () => null,
      (error: unknown) => error,
    );
  }

  it.each(echoes)("never give the form's secrets back from a connection test: %s", async (echo) => {
    const refused = await testing(
      () =>
        new NoviError("datasource-unavailable", `The service said: ${echo}`, {
          details: { said: echo, nested: [{ again: echo }] },
        }),
    );
    expect(isNoviError(refused) && refused.code).toBe("datasource-unavailable");
    const shown = JSON.stringify(isNoviError(refused) ? refused.toBody() : refused);
    expect(shown).toContain("[hidden]");
    expect(shown).not.toContain(token);
    expect(shown).not.toContain(encodeURIComponent(token));
    expect(shown).not.toContain(Buffer.from(`:${token}`).toString("base64"));
  });

  it("take them out of an error that is not Novi's, and out of one thrown on connecting", async () => {
    for (const at of ["connect", "test"] as const) {
      const refused = await testing(() => new TypeError(`fetch ${echoes[1]}`), at);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).not.toContain(encodeURIComponent(token));
      expect((refused as Error).name).toBe("TypeError");
      expect((refused as Error).cause).toBeUndefined();
    }
  });

  it("are bounded in length", () => {
    const long = errorWithoutSecrets(new NoviError("datasource-unavailable", "x".repeat(5000)), []);
    expect(Array.from(long.message).length).toBe(1000);
  });
});
