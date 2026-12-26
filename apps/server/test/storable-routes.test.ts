import {
  AUTO_VISUALIZATION,
  authRoutes,
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  type ErrorBody,
  groupRoutes,
  lit,
  meRoutes,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
  routeUrl,
  type StructuredQuery,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rateLimits } from "../src/db/schema.ts";
import { choicesOf, contracts, holding, type Place, textPlaces } from "./support/contract-text.ts";
import { documentOf } from "./support/dashboards.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { tableIdOf } from "./support/tables.ts";

/**
 * Text the application database cannot hold, sent to every place every
 * route takes text at (the places are walked from the contracts, so a route
 * added later is here without a line of its own), on PGlite and on the
 * PostgreSQL server: refused as invalid by its path, never a failure of the
 * server, never repeated and never logged. The places whose text is not
 * saved are listed by hand below, so one more is a change someone reads.
 */

/** What no answer and no line of the log may hold. */
const MARK = "Zq7markedtext";
const NUL = `${MARK}\0`;
const HALF = `${MARK}\ud83d`;
const REFUSED =
  /^This holds a character that cannot be saved: .*Remove it, or type the text again\.$/;

/** Values a run compares with or binds: they go to the data source, which answers for U+0000. */
const PARAMETERS = String.raw`parameters\.any(\.0|\.from|\.to)?`;
const DEFAULT = String.raw`default(\.0|\.from|\.to)?`;
const QUERY = String.raw`query\.(stages\.0\.(joins\.0\.on|(custom|breakouts|aggregations)\.0\.expr|filters\.0|orderBy\.0\.by)\.value|text|tags\.0\.${DEFAULT})`;
const WINDOW = String.raw`view\.pivot\.sort\.0\.by\.across|window\.(parent|keys)\.0`;
const DRAFT = String.raw`draft\.(parameters\.0\.(${DEFAULT}|values\.options\.0\.value)|cards\.0\.${QUERY})`;
const body = (...places: string[]) => new RegExp(`^body\\.(${places.join("|")})$`);
const REVIEW = body(String.raw`reviewValues\.any\.any(\.0|\.from|\.to)?`);

/** Every place whose text is not saved, by its route: passwords checked, and what goes to a data source. */
const NOT_SAVED: Record<string, RegExp> = {
  "authRoutes.signIn": body("password"),
  "meRoutes.changePassword": body("currentPassword"),
  "tokenRoutes.create": body("password"),
  "publicLinkRoutes.preview": REVIEW,
  "publicLinkRoutes.make": REVIEW,
  "publicLinkRoutes.publish": REVIEW,
  "publicLinkRoutes.takeOver": REVIEW,
  "runRoutes.question": body(PARAMETERS),
  "runRoutes.dashboard": body(PARAMETERS, DRAFT),
  "runRoutes.newDashboard": body(PARAMETERS, DRAFT),
  "runRoutes.adHoc": body(PARAMETERS, QUERY),
  "runRoutes.questionWindow": body(PARAMETERS, WINDOW),
  "runRoutes.cardWindow": body(PARAMETERS, WINDOW),
  "runRoutes.queryWindow": body(PARAMETERS, WINDOW, QUERY),
  "runRoutes.downloadQuestion": body(PARAMETERS),
  "runRoutes.downloadCard": body(PARAMETERS),
  "runRoutes.downloadAdHoc": body(PARAMETERS, QUERY),
  "runRoutes.sql": body(QUERY),
  "runRoutes.fieldValues": /^query\.search$/,
  "runRoutes.parameterValues": body(PARAMETERS, "search"),
  "visitorRoutes.run": body(PARAMETERS),
  "visitorRoutes.values": body(PARAMETERS, "search"),
};
/** Those whose text is only checked against a hash: nothing in it is refused for what it holds. */
const PASSWORDS = /^(authRoutes\.signIn|meRoutes\.changePassword|tokenRoutes\.create)$/;

interface Row {
  route: string;
  part: "params" | "query" | "body";
  place: Place;
  /** The place as a refusal names it: `body.query.source.table`. */
  path: string;
  /** Whether its text is not saved. */
  exempt: boolean;
}

const ROWS: Row[] = contracts().flatMap(([route, contract]) =>
  (["params", "query", "body"] as const).flatMap((part) =>
    textPlaces(contract[part]).map((place): Row => {
      // One value of a list in an address is that value: only several are a list.
      const path = [part, ...(part === "query" ? place.slice(0, 1) : place)].join(".");
      return { route, part, place, path, exempt: NOT_SAVED[route]?.test(path) === true };
    }),
  ),
);
const CONTRACTS = new Map(contracts());

describe("the places the contracts take text at", () => {
  it("are found on every route that takes any, and each listed as not saved is one", () => {
    expect(ROWS.length).toBeGreaterThan(900);
    for (const name of Object.keys(NOT_SAVED))
      expect(
        ROWS.some((row) => row.route === name && row.exempt),
        name,
      ).toBe(true);
    for (const place of ["authRoutes.signIn body.email", "groupRoutes.create body.description"])
      expect(ROWS.some((row) => `${row.route} ${row.path}` === place && !row.exempt)).toBe(true);
  });
});

/** Text a database holds, which must come back as it was sent. */
const ORDINARY: Record<string, string> = {
  blanks: "one  two\tthree\r\nfour   five",
  emoji: "👩‍👩‍👧‍👦 🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} 😀",
  "combining marks": "é and é, ก็, Z͑ͫ̓",
  "right-to-left marks": "‏שלום‫ עולם‬ مرحبا‎.",
  "characters no one draws": "a\u0001\u001f\u007f\u0085﷐￾￿\u{10ffff}b",
  "the replacement character": "a�b",
  "10,000 characters": "ž😀x\n".repeat(2_000),
};

for (const engine of ["PGlite", "PostgreSQL"] as const) {
  describe.skipIf(engine === "PostgreSQL" && !hasPostgres)(`on ${engine}`, () => {
    let server: TestServer;
    let admin: TestClient;
    let fresh: FreshDatabase | null = null;
    const failures = () => server.logs.lines.filter((line) => line.level === "error");

    beforeAll(async () => {
      fresh = engine === "PostgreSQL" ? await freshDatabase() : null;
      server = await createTestServer(fresh ? { database: await fresh.open() } : {});
      admin = await server.setupAdmin();
    }, 120_000);
    afterAll(async () => {
      await server?.stop();
      await fresh?.drop();
    });

    /** Sends one row's text as its route takes it, by an administrator. */
    async function send(row: Row, text: string) {
      const contract = CONTRACTS.get(row.route);
      if (!contract) throw new Error(`No route ${row.route}.`);
      // Params are read first: those not under test must be ones the route takes.
      const params = Object.fromEntries(
        [...contract.path.matchAll(/:(\w+)/g)].map(([, name]) => [
          name as string,
          choicesOf(contract.params, name as string)[0] ?? newId(),
        ]),
      );
      const holds = holding(row.place, text) as Record<string, string>;
      const input = {
        ...(contract.params
          ? { params: row.part === "params" ? { ...params, ...holds } : params }
          : {}),
        ...(row.part === "query" ? { query: holds } : {}),
        ...(row.part === "body" ? { body: holds } : {}),
      };
      return admin.call(contract, input as never);
    }

    it("refuses sign-in's email before anything is counted or looked up, with no account", async () => {
      const visitor = server.client({ ip: "198.51.100.20" });
      const counted = async () =>
        (await server.services.db.select({ n: sql<number>`count(*)::int` }).from(rateLimits))[0]?.n;
      const before = await counted();
      for (const email of [NUL, HALF, `${MARK}@example.com\0`]) {
        const error = await visitor.fails(
          authRoutes.signIn,
          { body: { email, password: "any password" } },
          "invalid-request",
        );
        expect(error.details?.issues).toEqual([
          { path: "body.email", message: expect.stringMatching(REFUSED) },
        ]);
        expect(error.message).not.toContain(MARK);
      }
      expect(await counted()).toBe(before);
      expect(failures()).toEqual([]);
      expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
    });

    it("refuses every text that would be saved or looked up, by its path, at every route", async () => {
      const wrong: string[] = [];
      for (const row of ROWS) {
        // A visitor's link is judged before their request is read (`storable-entrances.test.ts`).
        if (row.route.startsWith("visitorRoutes.")) continue;
        // Half a character cannot be written in an address: `bytes that are not UTF-8`, below.
        for (const text of row.part === "body" ? [NUL, HALF] : [NUL]) {
          const allowed = row.exempt && (text === NUL || PASSWORDS.test(row.route));
          const { status, body } = await send(row, text);
          const answer = JSON.stringify(body);
          const issues = (body as Partial<ErrorBody>).error?.details?.issues;
          const [issue] = (Array.isArray(issues) ? issues : []) as {
            path: string;
            message: string;
          }[];
          const refused = issue?.path === row.path && REFUSED.test(issue.message);
          // One not refused for its text is refused for the rest of its request, or finds nothing.
          if (
            status >= 500 ||
            (!allowed && status !== 400) ||
            refused === allowed ||
            answer.includes(MARK)
          )
            wrong.push(
              `${row.route} ${row.path} ${text === NUL ? "NUL" : "half"}: ${status} ${answer.slice(0, 200)}`,
            );
        }
      }
      expect(wrong).toEqual([]);
      expect(failures()).toEqual([]);
      expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
    }, 240_000);

    it("refuses a name inside what is sent as it does a value, without the name", async () => {
      const key = await admin.fails(
        groupRoutes.create,
        { body: { name: "Named", [NUL]: 1 } as never },
        "invalid-request",
      );
      expect(key.details?.issues).toEqual([
        { path: "body", message: expect.stringMatching(REFUSED) },
      ]);
      expect(JSON.stringify(key)).not.toContain(MARK);
    });

    /** A request written by hand, for what no client of ours would send. */
    const ask = (path: string, init: RequestInit = {}) =>
      server.app.request(path, {
        ...init,
        headers: {
          cookie: admin.cookie ?? "",
          origin: ORIGIN,
          "x-novi-request": "1",
          "content-type": "application/json",
        },
      });

    it("answers a body of the largest size with a refusal of a few pages", async () => {
      const key = "k".repeat(4_000);
      const deep = (text: string) => {
        let value: unknown = text;
        for (let at = 0; at < 20; at++) value = { [key]: value };
        return value;
      };
      const many = <T>(count: number, make: (at: number) => T) =>
        Array.from({ length: count }, (_, at) => make(at));
      for (const [body, says] of [
        [many(50, () => deep("a\0")), "cannot be saved"],
        [{ name: "Named", more: many(50, () => deep("a\0")) }, "cannot be saved"],
        // What the schema itself says names each key it does not know.
        [Object.fromEntries(many(1_000, (at) => [`${at}${key}`, 1])), "nrecognized"],
      ] as const) {
        const sent = JSON.stringify(body);
        expect(sent.length).toBeGreaterThan(4_000_000);
        expect(sent.length).toBeLessThan(4 * 1024 * 1024);
        const response = await ask(groupRoutes.create.path, { method: "POST", body: sent });
        const answer = await response.text();
        expect(response.status).toBe(400);
        expect(answer).toContain(says);
        expect(answer).toMatch(/… \(cut, [\d,]+ characters in full\)/);
        expect(answer.length).toBeLessThan(50_000);
      }
    }, 60_000);

    it("refuses a body whose bytes are not UTF-8, which would become other text", async () => {
      const latin1 = Buffer.from(`{"name":"Caf\xe9","description":"${MARK}"}`, "latin1");
      const halfway = Buffer.from('{"name":"Café"}', "utf8").subarray(0, 13);
      for (const sent of [latin1, halfway, Buffer.from([0x22, 0xed, 0xa0, 0x80, 0x22])]) {
        const response = await ask(groupRoutes.create.path, { method: "POST", body: sent });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: {
            code: "invalid-request",
            message: "The request holds text that is not UTF-8. Send it as UTF-8.",
          },
        });
      }
    });

    it("refuses an address whose bytes are not UTF-8, by its place, and logs none of it", async () => {
      const wrong: string[] = [];
      const places = ROWS.filter((row) => row.part !== "body" && !row.route.startsWith("visitor"));
      expect(places.length).toBeGreaterThan(100);
      for (const { route, part, path } of places) {
        const contract = CONTRACTS.get(route);
        const name = path.split(".")[1] ?? "";
        if (!contract) throw new Error(`No route ${route}.`);
        const params = Object.fromEntries(
          [...contract.path.matchAll(/:(\w+)/g)].map(([, each]) => [
            each as string,
            each === name && part === "params"
              ? MARK
              : (choicesOf(contract.params, each as string)[0] ?? newId()),
          ]),
        );
        // Half a pair as three bytes, a byte alone, and a character cut short.
        for (const bytes of ["%ED%A0%80", "%ff", "%C3%A9%F0%9F%98"]) {
          const address = routeUrl(contract.path, params);
          const sent =
            part === "params"
              ? address.replace(MARK, `${MARK}${bytes}`)
              : `${address}?${name}=${MARK}${bytes}`;
          const response = await ask(sent, {
            method: contract.method,
            ...(contract.body ? { body: "{}" } : {}),
          });
          const answer = await response.text();
          const issues = `"issues":[{"path":"${path}","message":"The address holds text that is not UTF-8. Send it as UTF-8."}]`;
          if (response.status !== 400 || !answer.includes(issues) || answer.includes(MARK))
            wrong.push(`${route} ${path} ${bytes}: ${response.status} ${answer.slice(0, 200)}`);
        }
      }
      expect(wrong).toEqual([]);
      // Nor where nothing answers, or where the app's page does.
      for (const path of [`/api/v1/no-such/${MARK}%ED%A0%80`, `/questions/${MARK}%ff`])
        await ask(path);
      expect(JSON.stringify(server.logs.lines)).not.toContain(MARK);
      expect(failures()).toEqual([]);
    }, 120_000);

    it("reads an address that is text as it was written, percent signs and all", async () => {
      const found = async (search: string) => {
        const response = await ask(`/api/v1/users?${search}`);
        expect(response.status, search).toBe(200);
        return ((await response.json()) as { users: { name: string }[] }).users.length;
      };
      await server.addUser(admin, { email: "cafe@example.com", name: "Café 😀 100%ED" });
      expect(await found("q=Caf%C3%A9+%F0%9F%98%80")).toBe(1);
      expect(await found("q=100%25ED")).toBe(1);
      // Not an escape at all: itself, as every browser reads it.
      expect(await found("q=100%")).toBe(1);
      // An escaped percent sign begins no escape, whatever follows it.
      for (const path of ["/api/v1/users/x%25ED%25A0%2580", "/api/v1/users/caf%C3%A9%25"]) {
        const response = await ask(path);
        const body = (await response.json()) as ErrorBody;
        expect(response.status, path).toBe(400);
        expect(JSON.stringify(body), path).not.toContain("not UTF-8");
        expect(server.logs.lines.at(-1)).toMatchObject({ status: 400 });
      }
      expect(JSON.stringify(server.logs.lines.slice(-2))).toContain("café%25");
    });

    it("tells a password that no one can have what a wrong one is told", async () => {
      for (const password of ["correct horse\0", "correct horse\ud83d"]) {
        const visitor = server.client({ ip: "198.51.100.21" });
        const error = await visitor.fails(
          authRoutes.signIn,
          { body: { email: "admin@example.com", password } },
          "unauthenticated",
        );
        expect(error.message).toBe(
          "That email and password do not match an active account. Check them and try again.",
        );
        const current = await admin.fails(
          meRoutes.changePassword,
          { body: { currentPassword: password, newPassword: "another good one" } },
          "forbidden",
        );
        expect(current.message).toBe("Your current password is not right.");
        const chosen = await admin.fails(
          meRoutes.changePassword,
          { body: { currentPassword: "correct horse", newPassword: password } },
          "invalid-request",
        );
        expect(chosen.details?.issues).toEqual([
          { path: "body.newPassword", message: expect.stringMatching(REFUSED) },
        ]);
      }
      expect(JSON.stringify(server.logs.lines)).not.toContain("correct horse");
    });

    it("saves ordinary text as it was sent, in columns and in documents", async () => {
      server.fake.tables = [
        { schema: "public", name: "orders", columns: [{ name: "region", baseType: "string" }] },
      ];
      const source = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "h", database: "d", password: "right" },
          access: "query",
        },
      });
      await server.services.jobs.runDue();
      expect(await tableIdOf(admin, source.id, "orders")).toBeTruthy();
      const query = (value: string): StructuredQuery => ({
        type: "structured",
        version: 1,
        datasourceId: source.id,
        source: { type: "table", schema: "public", table: "orders" },
        stages: [{ filters: [call("=", [col("region"), lit(value)])] }],
      });
      for (const [name, text] of Object.entries(ORDINARY)) {
        // A description is trimmed at its ends, as it was.
        const said = text.trim();
        const group = await admin.ok(groupRoutes.create, { body: { name, description: text } });
        const groups = await admin.ok(groupRoutes.list, {});
        expect(groups.groups.find((each) => each.id === group.id)?.description, name).toBe(said);
        const place = await admin.ok(collectionRoutes.create, {
          body: { name, description: text, parentId: ROOT_COLLECTION_ID },
        });
        const question = await admin.ok(questionRoutes.create, {
          body: {
            name,
            description: text,
            collectionId: place.id,
            query: query(text),
            visualization: { ...AUTO_VISUALIZATION, settings: { [text.slice(0, 60)]: text } },
          } as never,
        });
        const read = await admin.ok(questionRoutes.get, { params: { id: question.id } });
        expect(read.description, name).toBe(said);
        expect(read.query, name).toEqual(query(text));
        expect(read.visualization, name).toMatchObject({
          settings: { [text.slice(0, 60)]: text },
        });
        const made = await admin.ok(dashboardRoutes.create, {
          body: { name, description: text, collectionId: place.id },
        });
        const board = documentOf(await admin.ok(dashboardRoutes.get, { params: { id: made.id } }));
        const card = { id: newId(), tabId: board.tabs?.[0]?.id ?? null, x: 0, y: 0, w: 6, h: 4 };
        await admin.ok(dashboardRoutes.save, {
          params: { id: made.id },
          body: { ...board, cards: [{ ...card, kind: "text", text }] },
        });
        const saved = await admin.ok(dashboardRoutes.get, { params: { id: made.id } });
        expect(saved.cards[0], name).toMatchObject({ kind: "text", text });
      }
    }, 120_000);
  });
}
