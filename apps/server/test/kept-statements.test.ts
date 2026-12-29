import { messages, type PGlite, types } from "@electric-sql/pglite";
import { expect, it, onTestFinished, vi } from "vitest";
import { type EmbeddedClient, keepingStatements } from "../src/db/kept-statements.ts";
import { plainPglite } from "./support/embedded.ts";

/** What asks: PGlite itself, or one of its transactions. */
type Asks = Pick<EmbeddedClient, "query">;

/** All that a statement answered, or all that its error says but where in PostgreSQL's source it was raised. */
async function told(asked: Promise<unknown>): Promise<unknown> {
  try {
    return await asked;
  } catch (error) {
    if (!(error instanceof messages.DatabaseError)) return error;
    const { file, line, routine, length, ...rest } = error;
    return { ...rest, message: error.message, name: error.name };
  }
}

const asText = (value: string) => value;
/** As Drizzle asks: rows as lists, and times as text, their arrays too. */
const LIKE_DRIZZLE = {
  rowMode: "array" as const,
  parsers: { [types.TIMESTAMPTZ]: asText, [types.DATE]: asText, 1182: asText },
};

const TABLES = `
  create table things (id int primary key, name text unique, price numeric, seen timestamptz, day date, made timestamp,
    whole bigint, share float8, yes boolean, raw bytea, facts jsonb, tags text[], days date[], own uuid);
  create table parts (thing int references things(id), name text);
  create table later (thing int references things(id) deferrable initially deferred);`;
const FULL = [
  1,
  'Š "a", {b}\\',
  "12345678901234567890.123456789",
  new Date("2026-03-01T10:20:30.123Z"),
  "2026-03-01",
  new Date("2026-03-01T10:20:30.123Z"),
  9007199254740993n,
  0.1,
  true,
  new Uint8Array([0, 1, 255]),
  { a: [1, null, "ž"] },
  ['x"y', null, "{,}"],
  ["2026-03-01"],
  "00000000-0000-7000-8000-0000000000a1",
];
const PLACES = FULL.map((_, index) => `$${index + 1}`).join(", ");
const INSERT = `insert into things values (${PLACES})`;

/** Each is asked of PGlite's own `query` and of the one that keeps statements, and must be told the same. */
const ASKED: Record<string, (client: EmbeddedClient) => Promise<unknown[]>> = {
  "values of every kind, written and read": async (client) => {
    const read = "select * from things where id >= $1 order by id";
    return [
      await told(client.query(INSERT, FULL)),
      await told(client.query(INSERT, [2, ...FULL.slice(1).map(() => null)])),
      await told(client.query(INSERT, [3, "c", ...FULL.slice(2).map(() => undefined)])),
      await told(client.query(read, [0])),
      await told(client.query(read, [2], LIKE_DRIZZLE)),
      await told(client.query(read, ["1"], LIKE_DRIZZLE)),
      await told(client.query(read, [9])),
      await told(client.query("select * from things order by id", [], LIKE_DRIZZLE)),
      await told(client.query("select * from things order by id")),
      await told(
        client.query("select 1 as a, 2 as a, $1::int[] as b", [
          [
            [1, 2],
            [3, 4],
          ],
        ]),
      ),
    ];
  },
  "rows changed, returned and counted": async (client) => {
    const add = "insert into things (id, name) select n, n::text from generate_series(1, $1) n";
    const change = "update things set name = name || $1 where id > $2 returning id, name";
    return [
      await told(client.query(add, [5])),
      await told(client.query(change, ["!", 3])),
      await told(client.query("delete from things where id = any($1)", [[1, 2, 77]])),
      await told(client.query("delete from things")),
    ];
  },
  "statements that fail, twice each": async (client) => {
    const all: unknown[] = [await told(client.query(INSERT, FULL))];
    const failing: [string, unknown[]?][] = [
      [INSERT, FULL],
      ["insert into parts values ($1, $2)", [7, "p"]],
      ["insert into later values ($1)", [7]],
      ["insert into later values (7)"],
      ["select $1::int", ["x"]],
      ["select 1 / $1::int", [0]],
      ["select nothing from things where id = $1", [1]],
      ["select * from nowhere"],
      ["selec $1", [1]],
      ["select 1; select 2"],
      ["select $1::boolean", ["perhaps"]],
      ["select id from things where id = $1", []],
      [""],
    ];
    for (const [text, params] of [...failing, ...failing]) {
      all.push(await told(client.query(text, params)));
    }
    return all;
  },
  "a transaction, a savepoint, and what failed in them": async (client) => {
    const all: unknown[] = [];
    const add = "insert into things (id, name) values ($1, $2)";
    const count = "select count(*) as n from things where id < $1";
    const ask = async (asks: Asks, text: string, params?: unknown[]) =>
      all.push(await told(asks.query(text, params)));
    await ask(client, count, [100]);
    const kept = client.transaction(async (tx) => {
      await ask(tx, add, [1, "a"]);
      await ask(tx, "savepoint sp1");
      await ask(tx, add, [1, "a"]);
      await ask(tx, count, [100]);
      await ask(tx, "select 1");
      await ask(tx, "rollback to savepoint sp1");
      await ask(tx, count, [100]);
      await ask(tx, "select set_config('lock_timeout', $1, true)", ["77ms"]);
      await ask(tx, "select id from things where id = $1 for update", [1]);
      await ask(tx, "select pg_advisory_xact_lock($1)", [5]);
      await ask(tx, "select count(*) from pg_locks where locktype = $1", ["advisory"]);
      await ask(tx, "show lock_timeout");
      return "done";
    });
    all.push(await told(kept));
    await ask(client, "show lock_timeout");
    let ended: Asks | undefined;
    const undone = client.transaction(async (tx) => {
      ended = tx;
      await ask(tx, add, [2, "b"]);
      await ask(tx, "select max(name) from things where id > $1", [0]);
      throw new Error("Given up.");
    });
    all.push(await told(undone));
    const failed = client.transaction(async (tx) => {
      await ask(tx, add, [1, "a"]);
    });
    all.push(await told(failed));
    await ask(client, "select max(name) from things where id > $1", [0]);
    if (ended) await ask(ended, count, [100]);
    return all;
  },
  "a table that changes under its statements, for good and not": async (client) => {
    const all: unknown[] = [];
    const read = "select whole, name from things where whole = $1";
    const alter = (type: string) =>
      `alter table things alter whole type ${type} using whole::${type}`;
    const ask = async (asks: Asks, text: string, params?: unknown[]) =>
      all.push(await told(asks.query(text, params)));
    await ask(client, "insert into things (id, whole) values ($1, $2)", [1, 5]);
    await ask(client, read, [5]);
    await ask(client, alter("text"));
    await ask(client, read, ["5"]);
    const undone = client.transaction(async (tx) => {
      await ask(tx, alter("int"));
      await ask(tx, read, [5]);
      await ask(tx, "select id, whole from things where id = $1", [1]);
      throw new Error("Given up.");
    });
    all.push(await told(undone));
    await ask(client, read, ["5"]);
    await ask(client, "select id, whole from things where id = $1", [1]);
    await ask(client, `do $$ begin ${alter("bigint")}; end $$`);
    await ask(client, read, [5]);
    await ask(client, "drop table things cascade");
    await ask(client, read, ["5"]);
    return all;
  },
  "options that PGlite alone knows, and a parser that fails": async (client) => {
    const all: unknown[] = [];
    const ask = async (asks: Asks) => {
      const notice = { onNotice: (told: { message?: string }) => all.push(told.message) };
      const raise = "do $$ begin raise notice 'heard'; end $$";
      all.push(
        await told(asks.query("select $1 as a", ["1"], { paramTypes: [types.INT4] })),
        await told(
          asks.query("select $1::int as a", ["1"], { serializers: { [types.INT4]: () => "2" } }),
        ),
        await told(asks.query(raise, [], notice)),
        await told(
          asks.query("copy parts (name) from '/dev/blob'", [], { blob: new Blob(["a\nb\n"]) }),
        ),
        await told(asks.query("select name from parts order by name")),
      );
    };
    await ask(client);
    await client.transaction(ask);
    const parsers = {
      [types.INT4]: () => {
        throw new Error("Not read.");
      },
    };
    const add = "insert into things (id) values ($1) returning id";
    all.push(await told(client.query(add, [1], { parsers })));
    all.push(await told(client.query("select id from things where id > $1", [0])));
    return all;
  },
  "several at once, one of them while a transaction is open, and what each tells": async (
    client,
  ) => {
    const all: unknown[] = [];
    client.onNotification((_, payload) => all.push(payload));
    await client.exec("listen news");
    const tell = "select pg_notify('news', $1)";
    let outside: Promise<unknown> | undefined;
    const open = client.transaction(async (tx) => {
      outside = client
        .query("select count(*) as n from things where id > $1", [0])
        .then(({ rows }) => all.push(rows));
      await tx.query(tell, ["committed"]);
      await tx.query("insert into things (id) values ($1)", [1]);
      await Promise.all([1, 2].map((n) => tx.query("select $1::int as n", [n])));
      all.push("committing");
    });
    await open;
    await outside;
    const undone = client.transaction(async (tx) => {
      await tx.query(tell, ["rolled back"]);
      throw new Error("Given up.");
    });
    all.push(await told(undone));
    await client.query(tell, ["alone"]);
    all.push(await Promise.all([3, 4].map((n) => client.query("select $1::int as n", [n]))));
    return all;
  },
  "a statement at work as the database closes, and one after": async (client) => {
    const text = "select count(*) as n from generate_series(1, $1) n";
    const atWork = [told(client.query(text, [20_000])), told(client.query(text, [2]))];
    await client.close();
    return Promise.all([...atWork, told(client.query(text, [3]))]);
  },
};

/** A database with the tables, in memory. */
async function database(): Promise<PGlite> {
  const client = await plainPglite();
  onTestFinished(async () => {
    if (!client.closed) await client.close();
  });
  await client.exec(TABLES);
  return client;
}

it.each(Object.entries(ASKED))("answers as PGlite itself: %s", async (_, asked) => {
  const [plain, own] = await Promise.all([database(), database()]);
  const keeping = await keepingStatements(own);
  // As durable too: what is written goes to its files as often, and before the same answers.
  const synced = [plain, own].map((client) => {
    const at: unknown[] = [];
    const { syncToFs } = client;
    vi.spyOn(client, "syncToFs").mockImplementation(async () => {
      at.push("begun");
      await syncToFs.call(client);
      await new Promise((resolve) => setImmediate(resolve));
      at.push("done");
    });
    return at;
  });
  expect(await asked(keeping)).toStrictEqual(await asked(plain));
  expect(synced[1]).toEqual(synced[0]);
});

/** Every order of four asked at once, of these kinds. */
const KINDS = ["query", "transaction", "exec"] as const;
const ORDERS = [1, 2, 3].reduce<(typeof KINDS)[number][][]>(
  (orders) => orders.flatMap((order) => KINDS.map((kind) => [...order, kind])),
  KINDS.map((kind) => [kind]),
);

it("runs statements and transactions in the order they were asked, as PGlite does", async () => {
  const clients = await Promise.all([database(), database(), database()]);
  const [plain, own, locked] = clients;
  let turn = 0;
  /** The lock on the data directory, whose answer takes longer every other time. */
  const held = async () => {
    if (turn++ % 2 === 0) for (let i = 0; i < 3; i++) await new Promise(setImmediate);
  };
  const asked = ORDERS.flatMap((order) => order.map((kind, at) => `${order}, ${kind} at ${at}`));
  for (const client of [
    plain,
    await keepingStatements(own),
    await keepingStatements(locked, { held }),
  ]) {
    await client.exec("create table asked (at serial, what text)");
    const add = "insert into asked (what) values ($1)";
    for (const order of ORDERS) {
      const ask = (kind: (typeof KINDS)[number], at: number): Promise<unknown> => {
        const what = `${order}, ${kind} at ${at}`;
        if (kind === "query") return client.query(add, [what]);
        if (kind === "transaction") return client.transaction((tx) => tx.query(add, [what]));
        return client.exec(`insert into asked (what) values ('${what}')`);
      };
      await Promise.all(order.map(ask));
    }
    const { rows } = await client.query("select what from asked order by at", [], {
      rowMode: "array",
    });
    expect(rows.flat()).toEqual(asked);
  }
});

it("keeps no statement as long as its rows", async () => {
  const own = await database();
  const client = await keepingStatements(own);
  for (const length of [2_000, 2_001]) await client.query("select $1 as a".padEnd(length), ["a"]);
  const { rows } = await own.query(
    "select length(statement) as length from pg_prepared_statements where name <> ''",
  );
  expect(rows).toEqual([{ length: 2_000 }]);
});

it("refuses a value that is neither text nor bytes, and answers the next statement", async () => {
  const client = await keepingStatements(await database());
  for (const value of [1.5, new Date(0), { a: 1 }]) {
    await expect(
      client.query("select $1::text as a, $2::int[] as b", ["a", value]),
    ).rejects.toThrow(TypeError);
    const { rows } = await client.query("select $1::int as n", [1]);
    expect(rows).toEqual([{ n: 1 }]);
  }
});

it("asks for the lock on the data directory before anything of its own runs", async () => {
  const own = await database();
  const ran = vi.spyOn(own, "exec");
  const held = () => Promise.reject(new Error("The directory was lost."));
  await expect(keepingStatements(own, { held })).rejects.toThrow("The directory was lost.");
  expect(ran).not.toHaveBeenCalled();
});

it("keeps statements with values up to its bound, the last used, and plans each run for its values", async () => {
  const own = await database();
  const of = (table: string) => `select name from ${table} where name = $1`;
  const client = await keepingStatements(own, { most: 2 * (of("things").length + 150) });
  const ask = (text: string) => client.query(text, ["a"]);
  await client.query("select name from things");
  await expect(ask("select name from nowhere where name = $1")).rejects.toThrow("nowhere");
  for (let run = 0; run < 7; run++) await ask(of("things"));
  await ask(of("parts"));
  await ask(of("things"));
  // A trip that never came back may not have closed what this one pushed out: the next does.
  const send = own.execProtocolStream.bind(own);
  const trips = vi.spyOn(own, "execProtocolStream");
  trips.mockImplementationOnce(send).mockRejectedValueOnce(new Error("Cut off."));
  await expect(ask(of("groups"))).rejects.toThrow("Cut off.");
  await ask(of("groups"));
  await ask(`${of("users")} -- ${"longer than the bound ".repeat(20)}`);
  trips.mockClear();
  await ask(of("things"));
  expect(trips).toHaveBeenCalledTimes(1);
  await client.transaction(async (tx) => {
    trips.mockClear();
    await tx.query(of("things"), ["a"]);
    expect(trips).toHaveBeenCalledTimes(1);
  });
  const { rows } = await own.query(
    "select statement, generic_plans, custom_plans from pg_prepared_statements where name <> '' order by name",
  );
  expect(rows).toEqual([
    { statement: of("things"), generic_plans: 0, custom_plans: 10 },
    { statement: of("groups"), generic_plans: 0, custom_plans: 1 },
  ]);
});
