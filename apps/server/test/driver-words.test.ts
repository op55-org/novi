import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
  type Connection,
  createConnectContext,
  type Driver,
  type IntrospectedTable,
  queryFailed,
  readExecutionFailure,
  type SyncedConnection,
  type SyncedKind,
} from "@novi/connectors";
import {
  datasourceRoutes,
  type FormSpec,
  type FormValue,
  NoviError,
  type Query,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
  secretKeys,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectDriver } from "../src/datasources/driver-words.ts";
import { agentUsage, fields, jobs, queryExecutions, rateLimits, tables } from "../src/db/schema.ts";
import {
  builtinEngines,
  builtinSyncedKinds,
  type EngineDefinition,
  engineLanguages,
  syncedEngine,
} from "../src/engines.ts";
import { withoutItsSecrets } from "../src/services/parts.ts";
import { connect as connectAgent, makeToken, turnOnAgents } from "./support/agents.ts";
import {
  changeSource,
  createTestServer,
  type TestClient,
  type TestServer,
} from "./support/server.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * Every engine Novi has, its driver replaced by one that quotes the
 * source's secrets in whatever it says, at every moment it may speak:
 * connecting, testing, listing tables, running, giving rows, stopping,
 * and closing. None of them is in what a route or an agent's tool answers,
 * in what the log has, or in the rows kept. An engine joins by being in
 * the list.
 */

const PASSWORD = "p@ss wörd/7+'(!)";
const TOKEN = "tok_9f8e7d6c5b4a";
/** What a synced kind exchanged the token for, which it tells of (`heldSecret`). */
const SESSION = "sess-1a2b3c4d5e6f";
const inForm = new URLSearchParams({ value: PASSWORD }).toString().slice("value=".length);
/** What a driver says, whatever it is saying it of; a synced kind's has its session besides. */
const WORDS = `no entry for ${PASSWORD}, sent as ${encodeURIComponent(PASSWORD)} and ${inForm}, with ${TOKEN}`;
let words = WORDS;
const NEVER = [PASSWORD, encodeURIComponent(PASSWORD), inForm, TOKEN];

function holdsNone(kept: unknown, what: string, values: readonly string[] = NEVER): void {
  const text = JSON.stringify(kept ?? null);
  for (const value of values) expect(text, what).not.toContain(value);
}

/** How a driver may put it: as Novi's errors, as an engine's refusal, as a library's, and with a code. */
const ERRORS: Readonly<Record<string, () => unknown>> = {
  "Novi's": () =>
    new NoviError("datasource-unavailable", `The server said: ${words}`, {
      details: { databaseMessage: words, sent: { [words]: [words] } },
      cause: new Error(words),
    }),
  "an engine's": () => queryFailed(words),
  "a library's": () => new TypeError(`Invalid header: ${words}`, { cause: new Error(words) }),
  "a coded one": () =>
    Object.assign(new Error(`refused: ${words}`), { code: "ECONNREFUSED", address: words }),
  "no error": () => words,
};

const FORM: FormSpec = {
  sections: [
    {
      controls: [
        { kind: "text", key: "host", label: "Host", required: true },
        { kind: "secret", key: "password", label: "Password", required: true },
        { kind: "secret", key: "token", label: "Token", required: true },
      ],
    },
  ],
};
const settings = (host: string): FormValue => ({ host, password: PASSWORD, token: TOKEN });

type Moment =
  | "connect"
  | "test"
  | "list"
  | "list later"
  | "run"
  | "rows"
  | "rows later"
  | "stop"
  | "close";
/** When the driver speaks next, how, and how often it has. */
let moment: Moment | null = null;
let error: () => unknown = () => words;
let spoke = 0;
function speaks(at: Moment): void {
  if (moment !== at) return;
  spoke++;
  throw error();
}

const ORDERS: IntrospectedTable = {
  schema: null,
  name: "orders",
  kind: "table",
  description: null,
  rowEstimate: null,
  columns: [
    {
      name: "status",
      databaseType: "text",
      baseType: "string",
      temporalStorage: null,
      nullable: true,
      primaryKey: false,
      declaredPrimaryKey: false,
      position: 0,
      description: null,
    },
  ],
  foreignKeys: [],
  partitionKey: [],
  sortKey: [],
  mainTime: null,
};

/** `engine` as it is but for what its driver does, which is to speak. */
function speaking(engine: EngineDefinition): EngineDefinition {
  const driver: Driver = {
    ...engine.driver,
    form: FORM,
    async connect(_config, context): Promise<Connection> {
      speaks("connect");
      return {
        async test() {
          speaks("test");
          return { version: `1.0 (${WORDS})` };
        },
        async *introspect() {
          speaks("list");
          yield [ORDERS];
          speaks("list later");
        },
        async run(_request, options) {
          context.waitingForEngine?.(options.runId, `Waiting: ${WORDS}`);
          context.engineEnded?.({
            cause: "ended",
            code: 1,
            signal: WORDS,
            waiting: 1,
            shared: false,
            apart: false,
            runIds: [],
          });
          if (moment === "stop") {
            spoke++;
            options.lingering?.(Promise.resolve({ confirmed: false, reason: WORDS }));
            options.lingering?.(Promise.reject(error()));
            throw new NoviError("query-failed", "It was stopped.");
          }
          speaks("run");
          async function* batches() {
            speaks("rows");
            yield [["Paid"]];
            speaks("rows later");
            return { complete: true } as const;
          }
          return {
            columns: [{ name: "c0", databaseType: "text", baseType: "string" as const }],
            batches: batches(),
            engineId: WORDS,
            readAhead: () => ({ rows: 0, bytes: 0 }),
          };
        },
        async close() {
          speaks("close");
        },
      };
    },
  };
  return { ...engine, driver };
}

/** Places in the service a pull has reached: each its own, or a sync says it is led round. */
let places = 0;

/** A kind of synced source by that id, which speaks as it connects, is tested, and is read. */
const speakingKind = ({ id, displayName, experimental, limits }: SyncedKind): SyncedKind => ({
  id,
  displayName,
  experimental,
  limits,
  form: FORM,
  scope: ({ host }) => ({ host: String(host ?? "") }),
  async connect(_config, context): Promise<SyncedConnection> {
    context.heldSecret?.(SESSION);
    speaks("connect");
    return {
      async test() {
        speaks("test");
        return { version: `1.0 (${SESSION})` };
      },
      async tables() {
        speaks("list");
        return [{ name: "orders", key: ["id"], columns: [{ name: "id", type: "integer" }] }];
      },
      async pull() {
        speaks("run");
        async function* batches() {
          speaks("rows");
          yield { rows: [{ id: 1 }], resume: ++places };
          speaks("rows later");
          return { mark: 1 };
        }
        return { replaces: { kind: "table" } as const, batches: batches() };
      },
      async close() {
        speaks("close");
      },
    };
  },
});

const databases = builtinEngines().filter((engine) => engine.synced === undefined);
/** An uploaded file's source is given no secret, and nothing connects anywhere for it. */
const [given, managed] = [
  builtinSyncedKinds().filter((kind) => kind.managedFiles !== true),
  builtinSyncedKinds().filter((kind) => kind.managedFiles === true),
];

let server: TestServer;
let admin: TestClient;
let agent: Client;
let folder: string;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "novi-words-"));
  server = await createTestServer({
    engines: [...databases.map(speaking), ...given.map((kind) => syncedEngine(speakingKind(kind)))],
    env: { NOVI_SYNC_DIR: folder },
  });
  admin = await server.setupAdmin();
  await turnOnAgents(admin, { results: "rows" });
  const { secret } = await makeToken(admin, ["content:read", "data:read"]);
  agent = await connectAgent(server, secret);
});
afterAll(async () => {
  await agent?.close();
  await server?.stop();
  await rm(folder, { recursive: true, force: true });
});

async function runJobs(): Promise<void> {
  while (await server.services.jobs.runNext()) {
    // Next.
  }
}

/**
 * Has the driver speak at `at` and asks for each of `asks` then: in each of its ways where
 * `every`, else as a library does. How a thing is said is told apart in code all engines
 * share, so it is tried on one of them; that each engine is heard through it, on every one.
 */
async function whileItSpeaks(
  at: Moment,
  asks: Readonly<Record<string, () => Promise<unknown>>>,
  every = true,
): Promise<void> {
  const ways = Object.entries(ERRORS);
  for (const [way, made] of every ? ways : ways.filter(([way]) => way === "a library's")) {
    for (const [name, ask] of Object.entries(asks)) {
      // What an earlier ask used up, and the sync it left to be tried again.
      for (const table of [rateLimits, agentUsage, jobs]) await server.services.db.delete(table);
      const before = spoke;
      [moment, error] = [at, made];
      let told: unknown;
      try {
        told = await ask();
      } catch (thrown) {
        // A file cut short: its reader is told by the connection's end.
        told = thrown instanceof Error ? [thrown.message, thrown.cause] : thrown;
      } finally {
        moment = null;
      }
      const what = `${name}, as the driver speaks at ${at}, in ${way} words`;
      expect(spoke, `${what}: ${JSON.stringify(told)}`).toBeGreaterThan(before);
      holdsNone(told, what, [...NEVER, SESSION]);
    }
  }
}

const testing = (engine: string, id: string) => ({
  "a test of settings": () =>
    admin.call(datasourceRoutes.test, { body: { engine, settings: settings("elsewhere") } }),
  "a saved source's test": () => admin.call(datasourceRoutes.testSaved, { params: { id } }),
});
const syncing = (id: string) => ({
  "a sync": async () => {
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    return admin.ok(datasourceRoutes.get, { params: { id } });
  },
});

let moves = 0;
/** Moves the source, so its next use connects again. */
async function moved(id: string): Promise<void> {
  const { settingsVersion } = await admin.ok(datasourceRoutes.get, { params: { id } });
  await changeSource(admin, id, { settings: { host: `h${++moves}` }, settingsVersion });
}

/** Adds a source of `engine`, open to every person. */
const added = async (engine: string) =>
  (
    await admin.ok(datasourceRoutes.create, {
      body: { name: `On ${engine}`, engine, settings: settings("h"), access: "query" },
    })
  ).id;

describe("a driver that quotes its source's secrets", () => {
  it.each(databases.map((engine) => [engine.driver.id, engine] as const))(
    "is heard without them, on %s",
    async (engineId, engine) => {
      const every = engine === databases[0];
      const id = await added(engineId);
      await runJobs();
      const [field] = await server.services.db
        .select({ id: fields.id })
        .from(fields)
        .innerJoin(tables, eq(fields.tableId, tables.id))
        .where(eq(tables.datasourceId, id));
      if (field === undefined) throw new Error(`No table of ${engineId} was read.`);
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: id,
        source: { type: "table", schema: null, table: "orders" },
        stages: [{ fields: [{ type: "column", name: "status" }] }],
      };
      const question = await admin.ok(questionRoutes.create, {
        body: {
          name: `Orders on ${engineId}`,
          collectionId: (await admin.me()).user.personalCollectionId ?? "",
          query,
          visualization: { type: "auto", settings: {} },
        },
      });
      const language = engineLanguages(engine)[0]?.id ?? "sql";
      const written: Query = {
        type: "native",
        version: 1,
        datasourceId: id,
        language,
        text: "select status from orders",
        tags: [],
      };
      const reading = {
        "a query": () => admin.call(runRoutes.adHoc, { body: { query, fresh: true } }),
        "a saved question": () =>
          admin.call(runRoutes.question, { params: { id: question.id }, body: { fresh: true } }),
        "a query written by hand": () =>
          admin.call(runRoutes.adHoc, { body: { query: written, fresh: true } }),
        "a field's values": () =>
          admin.call(runRoutes.fieldValues, { params: { id: field.id }, query: {} }),
        "a download": () => admin.call(runRoutes.downloadAdHoc, { body: { query, format: "csv" } }),
        "an agent's query": () =>
          agent.callTool({ name: "run_query", arguments: { query: { ...query } } }),
      };

      await moved(id);
      await whileItSpeaks(
        "connect",
        { ...testing(engineId, id), ...reading, ...syncing(id) },
        every,
      );
      await whileItSpeaks("test", testing(engineId, id), every);
      await whileItSpeaks("list", syncing(id), every);
      await whileItSpeaks("list later", syncing(id), every);
      for (const at of ["run", "rows", "rows later", "stop"] as const) {
        await whileItSpeaks(at, reading, every);
      }
      await whileItSpeaks(
        "close",
        {
          "a replaced pool": async () => {
            await admin.ok(datasourceRoutes.testSaved, { params: { id } });
            const said = "Closing a data source's connections failed.";
            const closed = () => server.logs.lines.filter((line) => line.msg === said).length;
            const before = closed();
            await moved(id);
            await waitFor(() => closed() > before, "the failed close to be logged");
          },
          "a tested connection": async () => {
            const before = spoke;
            const told = await admin.ok(datasourceRoutes.test, {
              body: { engine: engineId, settings: settings("elsewhere") },
            });
            await waitFor(() => spoke > before, "the driver to speak as it closes");
            return told;
          },
        },
        every,
      );
    },
  );

  describe.each(given.map((kind) => kind.id))("on %s, whose service is copied", (kind) => {
    const every = kind === given[0]?.id;
    let id: string;
    beforeAll(async () => {
      words = `${WORDS}, for ${SESSION}`;
      id = await added(kind);
    });

    it("is heard without them as it is connected, tested, and closed", async () => {
      await whileItSpeaks("connect", { ...testing(kind, id), ...syncing(id) }, every);
      await whileItSpeaks("test", testing(kind, id), every);
      await whileItSpeaks("close", testing(kind, id), every);
    });

    it("is heard without them as it is read", async () => {
      for (const at of ["list", "run", "rows", "rows later"] as const) {
        await whileItSpeaks(at, syncing(id), every);
      }
    });
  });

  it("leaves none in the log or in a run's row, where its words are kept without them", async () => {
    holdsNone(server.logs.lines, "the log", [...NEVER, SESSION]);
    const runs = await server.services.db.select().from(queryExecutions);
    expect(runs.length).toBeGreaterThan(0);
    holdsNone(runs, "the record of runs");
    // What was said is there, but for them.
    const text = JSON.stringify(server.logs.lines);
    for (const said of ["no entry for [hidden], sent as [hidden]", '"code":"ECONNREFUSED"']) {
      expect(text).toContain(said);
    }
  });

  it("is passed on as it is where it quotes none, so what kind of error it is still tells", () => {
    const call = { failed: "Not shown.", secrets: [PASSWORD, "port"] };
    const long = queryFailed("x".repeat(5_000));
    // Not a plain `NoviError`: the run tells an engine's end from a statement's fault by its class.
    const { error: body } = queryFailed("").toBody();
    const restarted = readExecutionFailure({ engine: "restarted", error: body });
    for (const error of [restarted, long, new TypeError("No.", { cause: long })]) {
      expect(withoutItsSecrets(error, call)).toBe(error);
    }
    // A secret in what caused it, or in what a library set on it, is not carried on either.
    for (const error of [
      new TypeError("No.", { cause: new Error(PASSWORD) }),
      Object.assign(new Error("No."), { code: "EPROTO", address: PASSWORD }),
      new AggregateError([new Error(PASSWORD)], "No."),
    ]) {
      const told = withoutItsSecrets(error, call) as Error & { code?: string };
      expect(told).not.toBe(error);
      expect([told.name, told.message, told.cause]).toEqual([error.name, "No.", undefined]);
      expect(Object.values(told)).not.toContain(PASSWORD);
      expect(told.code).toBe("code" in error ? "EPROTO" : undefined);
    }
  });

  it("tells a person who waits, and names a statement, without them", async () => {
    const [engine] = databases;
    if (engine === undefined) throw new Error("No engine is listed.");
    const waits: (string | undefined)[] = [];
    const connection = await connectDriver(speaking(engine), settings("h"), {
      ...createConnectContext(),
      waitingForEngine: (_run, message) => waits.push(message),
    });
    const { engineId } = await connection.run(
      { kind: "sql", text: "select 1", params: [] },
      { runId: "run", signal: new AbortController().signal, timeoutMs: 1_000 },
    );
    expect(waits).toEqual([expect.stringMatching(/^Waiting: no entry for \[hidden\], /)]);
    expect(engineId).toMatch(/^no entry for \[hidden\], /);
    holdsNone([waits, engineId], "what a wait and a statement's name say");
  });

  it("is every kind of source that has a secret", () => {
    for (const kind of managed) expect(secretKeys(kind.form), kind.id).toEqual([]);
  });
});
