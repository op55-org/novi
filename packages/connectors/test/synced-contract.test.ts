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
  duckdbDriver,
  errorWithoutSecrets,
  holdsSecret,
  MAX_SERVICE_TEXT,
  MIN_REMOVED_SECRET,
  roundSettings,
  type SyncedContext,
  type SyncedKind,
  syncedDriver,
  uploadedFiles,
  watchService,
  withoutSecrets,
} from "../src/index.ts";
import { Feed, feedKind } from "./support/feed-kind.ts";
import { closeNetwork, refused, throughFetch } from "./support/no-network.ts";

/**
 * What the machinery holds every kind of synced source to, whatever the
 * kind does: its scope follows its form, and it reaches the network only
 * through the context's fetch.
 */

/** The test kind with one more setting, which its scope reads or not as `scoped` says. */
function withRegion(
  scoped: boolean,
  placed: { endsRound?: string[]; readsAlike?: string[] } = {},
): SyncedKind {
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
    ...placed,
  };
}

it("reads a copy under the revision of the driver that opens it", () => {
  // Otherwise an answer saved from a copy would outlive a change in how DuckDB is read.
  expect(syncedDriver(feedKind(new Feed())).readingRevision).toBe(duckdbDriver().readingRevision);
  expect(duckdbDriver().readingRevision).toBeGreaterThan(1);
});

describe("a kind's scope", () => {
  it("is refused when it leaves out a setting that changes what is read", () => {
    const forgetful = withRegion(false);
    const said = /The feed kind's scope does not change with "region"/;
    expect(() => checkScope(forgetful)).toThrow(said);
    expect(() => syncedDriver(forgetful)).toThrow(said);
    expect(() => createSyncedKindRegistry([forgetful])).toThrow(said);
    expect(() => syncedDriver(withRegion(true))).not.toThrow();
  });

  it("may leave out a setting it names as ending a round or as reading alike, but never a secret", () => {
    expect(() => checkScope(withRegion(false, { endsRound: ["region"] }))).not.toThrow();
    expect(() => checkScope(withRegion(false, { readsAlike: ["region"] }))).not.toThrow();
    for (const list of ["endsRound", "readsAlike"] as const) {
      expect(() => checkScope(withRegion(false, { [list]: ["token"] }))).toThrow(
        new RegExp(`names the secret "token" in ${list}: a replaced secret always ends the round`),
      );
      expect(() => checkScope(withRegion(false, { [list]: ["zone"] }))).toThrow(
        new RegExp(`names "zone" in ${list}, which its form does not have`),
      );
    }
    expect(() =>
      checkScope(withRegion(false, { endsRound: ["region"], readsAlike: ["region"] })),
    ).toThrow(/names "region" both as ending a round and as reading alike/);
    // A setting its scope follows does not read alike: a change of it starts the copy over.
    expect(() => checkScope(withRegion(true, { readsAlike: ["region"] }))).toThrow(
      /names "region" as reading alike, but its scope changes with it/,
    );
  });

  it("begins a round with every setting and secret but those that read alike, in one order", () => {
    const kind = withRegion(false, { readsAlike: ["region"] });
    const one = roundSettings(kind, { account: "a", token: "t-1", region: "eu" });
    expect(roundSettings(kind, { region: "us", token: "t-1", account: "a" })).toBe(one);
    expect(roundSettings(kind, { account: "a", token: "t-2", region: "eu" })).not.toBe(one);
    expect(roundSettings(kind, { account: "b", token: "t-1", region: "eu" })).not.toBe(one);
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
      endsRound: ["signIn"],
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
          details: { said: echo, [echo]: 1, nested: [{ again: echo, [echo]: "named" }] },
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

  /** As a form's writer writes a value. */
  const formField = (value: string) => new URLSearchParams({ value }).toString().slice(6);

  /** Every form an honest echo of `secret` takes, by name. */
  function echoForms(secret: string): Record<string, string> {
    const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
    return {
      "as sent": secret,
      "encoded for a URL": encodeURIComponent(secret),
      "encoded for a URL twice": encodeURIComponent(encodeURIComponent(secret)),
      "in a form field": formField(secret),
      "in a form field, in lower case": formField(secret).replace(/%[0-9A-F]{2}/g, (byte) =>
        byte.toLowerCase(),
      ),
      "in a form field, encoded for a URL": encodeURIComponent(formField(secret)),
      "encoded for a URL by a strict writer": encodeURIComponent(secret).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
      "escaped for JSON": JSON.stringify(secret).slice(1, -1),
      "escaped for JSON, slashes too": JSON.stringify(secret).slice(1, -1).replaceAll("/", "\\/"),
      "escaped for JSON, all but letters and digits": secret.replace(
        /[^A-Za-z0-9]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
      "escaped for JSON as .NET writes it": secret.replaceAll("+", "\\u002B"),
      "escaped for JSON, some characters": secret.replaceAll("/", "\\/").replaceAll("=", "\\u003d"),
      "in base64 alone": base64(secret),
      "in base64 for URLs": base64(secret).replaceAll("+", "-").replaceAll("/", "_"),
      "in Basic authentication": base64(`:${secret}`),
      "in Basic authentication with a user": base64(`ann:${secret}`),
      "inside a longer base64, one before": base64(`t${secret}!`),
      "inside a longer base64, two before": base64(`to${secret}!!`),
      "inside a longer base64, three before": base64(`tok${secret}`),
      "inside a longer base64, four before": base64(`token=${secret}&more`),
    };
  }

  const secret = "pat-Abc+/123=xyz 01'(~*!)é 789";
  it.each(Object.entries(echoForms(secret)))(
    "take a secret out of a service's words %s",
    (_form, echoed) => {
      const kept = withoutSecrets(`The service said: ${echoed} (request 4711).`, [secret]);
      expect(kept).toContain("[hidden]");
      expect(kept).toContain("The service said: ");
      expect(kept).toContain("(request 4711).");
      // What remains holds no run of the secret's own characters, nor of its base64.
      expect(kept).not.toContain(echoed);
      expect(kept).not.toContain("123=xyz");
      expect(kept).not.toContain(Buffer.from(secret).toString("base64").slice(4, 16));
    },
  );

  it.each(Object.entries(echoForms(secret)))(
    "take a secret saved with blanks and line ends around it out as used without them, %s",
    (_form, echoed) => {
      for (const saved of [` ${secret}`, `${secret}\n`, `\t${secret} \r\n`]) {
        const words = `The service said: ${echoed} (request 4711).`;
        const kept = withoutSecrets(words, [saved]);
        expect(kept).toContain("[hidden]");
        expect(kept).toContain("(request 4711).");
        expect(kept).not.toContain(echoed);
        expect(kept).not.toContain("123=xyz");
        expect(kept).not.toContain(Buffer.from(secret).toString("base64").slice(4, 16));
        expect(holdsSecret(words, [saved])).toBe(true);
      }
    },
  );

  it("take a secret out as it is saved too, with what is around it", () => {
    const saved = ` ${secret}\n`;
    for (const echoed of [saved, encodeURIComponent(saved), JSON.stringify(saved).slice(1, -1)]) {
      expect(withoutSecrets(`Refused:${echoed}.`, [saved])).toBe("Refused:[hidden].");
    }
  });

  it("keep none of a service's words where a secret is too short without the blanks around it", () => {
    const saved = "abc1234\n";
    expect(saved.length).toBe(MIN_REMOVED_SECRET);
    expect(withoutSecrets("Login failed for password abc1234.", [saved])).not.toContain("abc1234");
  });

  it("take each of many secrets out in every form, whichever comes first", () => {
    const many = Array.from({ length: 40 }, (_, at) => `key-${100 + at}-z`);
    for (const each of many) {
      const echoed = Buffer.from(each, "utf8").toString("base64");
      expect(withoutSecrets(`Refused ${echoed}.`, many)).toBe("Refused [hidden].");
    }
  });

  it("leave no part of a secret that crosses the end of what is kept", () => {
    const at = MAX_SERVICE_TEXT - 6;
    const kept = withoutSecrets(`${"x".repeat(at)}${secret} and more`, [secret]);
    expect(Array.from(kept).length).toBe(MAX_SERVICE_TEXT);
    expect(kept.slice(at)).not.toMatch(/^pat/);
  });

  it("keep ordinary words whole around a secret of the shortest length they find", () => {
    const shortest = "abcdefgh";
    expect(shortest.length).toBe(MIN_REMOVED_SECRET);
    const words = "Request 12345678 for abcdefg failed at 2026-12-10; see https://example.com/abc.";
    expect(withoutSecrets(words, [shortest])).toBe(words);
    expect(withoutSecrets(`Login failed for ${shortest}.`, [shortest])).toBe(
      "Login failed for [hidden].",
    );
  });

  it.each(["x", "ab", "abc", "abcdefg"])(
    "keep none of a service's words for a source with a secret as short as %j",
    (short) => {
      const kept = withoutSecrets(`Login failed for password ${short}.`, [
        "a-long-enough-token",
        short,
      ]);
      expect(kept).not.toContain("Login failed");
      expect(kept).toMatch(/keeps none of the service's own words for this source/);
      expect(kept).toContain(`shorter than ${MIN_REMOVED_SECRET} characters`);
    },
  );

  it("say what Novi did and what status it got, in Novi's words, where a secret is too short to take out", async () => {
    const kind = feedKind(new Feed());
    const loud: SyncedKind = {
      ...kind,
      async connect(_given, context) {
        return {
          test: async (signal) => {
            const answer = await context.fetch("https://feed.example/sign-in", { signal });
            throw new NoviError("datasource-unavailable", `The service said: ${answer.text}`, {
              details: { said: answer.text, retryAfterSeconds: 30, "tries for abc": 2 },
            });
          },
          tables: async () => [],
          pull: async () => {
            throw new Error("Not reached.");
          },
          close: async () => {},
        };
      },
    };
    const source = await syncedDriver(loud).connect(
      { account: "a", token: "abc" },
      {
        ...createConnectContext(),
        synced: {
          copy: null,
          service: {
            fetch: async () => ({
              status: 401,
              headers: {},
              text: "Login failed for password abc.",
            }),
          },
        },
      },
    );
    const refused = await source.test().then(
      () => null,
      (error: unknown) => error,
    );
    expect(isNoviError(refused) && refused.toBody()).toEqual({
      error: {
        code: "datasource-unavailable",
        message: `The connection test failed. Novi's last request went to feed.example, which answered 401. Novi keeps none of the service's own words for this source: one of its secrets is shorter than ${MIN_REMOVED_SECRET} characters, too short to find and take out of them.`,
        details: { retryAfterSeconds: 30 },
      },
    });
  });

  it("keep each value a kind holds once, however often the kind names it", () => {
    const watched = watchService({ fetch: () => Promise.reject(new Error("no network")) });
    for (let time = 0; time < 1_000; time++) watched.context.heldSecret?.("a-session-token-0123");
    watched.context.heldSecret?.("another-token-4567");
    watched.context.heldSecret?.("");
    expect(watched.held).toEqual(["a-session-token-0123", "another-token-4567"]);
  });

  it("take out a value the kind holds as secret as the form's, in each form", async () => {
    const exchanged = "eyJ0eXAiOiJKV1Qi.exchanged-token/0123456789";
    for (const [form, echoed] of Object.entries(echoForms(exchanged))) {
      const kind = feedKind(new Feed());
      const exchanging: SyncedKind = {
        ...kind,
        async connect(given, context) {
          // As a kind that exchanges the form's credential for a token tells Novi of it.
          context.heldSecret?.(exchanged);
          const connection = await kind.connect(given, context);
          return {
            ...connection,
            test: async () => {
              throw new NoviError("datasource-unavailable", `The service said: ${echoed}`);
            },
          };
        },
      };
      const source = await syncedDriver(exchanging).connect(config, {
        ...createConnectContext(),
        synced: { copy: null, service: { fetch: () => Promise.reject(new Error("no network")) } },
      });
      const refused = await source.test().then(
        () => null,
        (error: unknown) => error,
      );
      const message = (refused as Error).message;
      expect({ form, hidden: message.includes("[hidden]") }).toEqual({ form, hidden: true });
      expect(message).not.toContain(echoed);
      expect(message).not.toContain("exchanged-token");
      expect(message).not.toContain(Buffer.from(exchanged).toString("base64").slice(4, 16));
    }
  });
});

it("a file source has no connection settings, credentials or network requests", async () => {
  const kind = uploadedFiles();
  expect(() => createSyncedKindRegistry([kind])).not.toThrow();
  const connection = await kind.connect(
    {},
    {
      fetch: async () => {
        throw Error("Unexpected network request");
      },
      files: [],
    },
  );
  try {
    expect(await connection.tables(new AbortController().signal)).toEqual([]);
  } finally {
    await connection.close();
  }
});
