import {
  Mutex,
  messages,
  type PGlite,
  parse,
  protocol,
  type QueryOptions,
  type Results,
  type Transaction,
} from "@electric-sql/pglite";

const { serialize } = protocol;

/**
 * How much text of statements the engine keeps parsed, in characters, each
 * counted as `OF_ANY` more, for what the engine holds of the shortest: some
 * 4 MB of its memory. All that every page asks takes 2.5 MB of it.
 */
const MOST_KEPT = 100_000;
const OF_ANY = 150;

/** The longest statement kept. Longer ones are mostly written for their rows, and seldom asked again. */
const LONGEST_KEPT = 2_000;

/** What a statement answers that changes tables or types, which one kept from before may no longer fit. */
const CHANGES_SCHEMA = /^(CREATE|ALTER|DROP|DO)\b/;

type Query = PGlite["query"];

/** A transaction as Novi uses it. */
type EmbeddedTransaction = Pick<Transaction, "query">;

/** PGlite as Novi uses it, and all that `keepingStatements` gives of it: what is not here cannot go past its order. */
export interface EmbeddedClient
  extends Pick<PGlite, "query" | "exec" | "onNotification" | "close"> {
  transaction<T>(work: (tx: EmbeddedTransaction) => Promise<T>): Promise<T>;
}

/**
 * `client`, whose `query`, a transaction's too, answers as PGlite's own and
 * asks less of the engine. A statement with values is parsed once and kept,
 * up to `most`, the longest unused going first; it runs in one trip into
 * the engine, not six, planned each time for its values. One without values
 * is not kept, since PostgreSQL would keep its plan too, made while its
 * tables were small. A query's own parsers are laid over PGlite's, not
 * copied together with them all. One with other options than Drizzle's
 * (`rowMode`, `parsers`) is PGlite's own to answer.
 *
 * Statements and transactions run one after another, as they were asked, and
 * each waits for `held` first as its turn comes, failing when it rejects.
 * What was asked is answered once `saved`, called as its work ends, has
 * resolved, and fails when that rejects. Closing does nothing when `held`
 * rejects; otherwise it calls `closed` once the client is closed.
 *
 * Tables and types are changed by a `CREATE`, `ALTER`, `DROP`, or `DO` asked
 * of `query`, which forgets what was kept for them. A change made any other
 * way is not noticed, and Novi makes none: by `exec`, by a query that is
 * PGlite's own to answer, by a statement that answers as another kind
 * (`SELECT INTO`, `CREATE TABLE AS`, a function that alters a table), or by
 * another `search_path`.
 */
export async function keepingStatements(
  client: PGlite,
  {
    held,
    saved,
    closed,
    most = MOST_KEPT,
  }: {
    held?: () => Promise<void>;
    saved?: () => Promise<void>;
    closed?: () => Promise<void>;
    most?: number;
  } = {},
): Promise<EmbeddedClient> {
  /** By text, the last used last: its name in the engine, and what it was described as. */
  const kept = new Map<string, { name: string; described: messages.BackendMessage[] }>();
  let size = 0;
  const longest = Math.min(LONGEST_KEPT, most - OF_ANY);
  let made = 0;
  /** Closes what was forgotten, with the next trip. */
  let closing: Uint8Array[] = [];

  /** One trip into the engine, for what was `asked`, which an error carries as PGlite's own does. */
  const trip = async (asked: object, ...parts: Uint8Array[]) => {
    const all = Buffer.concat([...closing, ...parts, serialize.sync()]);
    const told = await client.execProtocolStream(all, { syncToFs: false, throwOnError: false });
    closing = [];
    let ran = false;
    for (const each of told) {
      if (each.name === "commandComplete") ran = true;
      // One raised as the statement commits, after it ran, carries nothing there either.
      if (each instanceof messages.DatabaseError) throw ran ? each : Object.assign(each, asked);
    }
    return told;
  };
  const forget = (tooMuch: () => boolean) => {
    for (const [text, { name }] of kept) {
      if (!tooMuch()) return;
      kept.delete(text);
      size -= text.length + OF_ANY;
      closing.push(serialize.close({ type: "S", name }));
    }
  };
  /** The statement of `text`, parsed: the one kept, or one made now and kept where it may be. */
  const prepared = async (asked: object, text: string, keep: boolean) => {
    const known = kept.get(text);
    if (known) {
      kept.delete(text);
      kept.set(text, known);
      return known;
    }
    const name = keep && text.length <= longest ? `kept_${++made}` : "";
    const { parse, describe } = serialize;
    const described = await trip(asked, parse({ name, text }), describe({ type: "S", name }));
    const statement = { name, described };
    if (name) {
      kept.set(text, statement);
      size += text.length + OF_ANY;
      forget(() => size > most);
    }
    return statement;
  };
  /** `value` as the engine is sent it, for its type. */
  const written = (value: unknown, type = 0) => {
    if (value === null || value === undefined) return null;
    const sent: unknown = (client.serializers[type] ?? String)(value);
    if (sent === null || typeof sent === "string" || ArrayBuffer.isView(sent)) return sent;
    if (sent instanceof ArrayBuffer) return sent;
    // PGlite's writer, one for the whole process, would fail half way, and the next statement with it.
    throw new TypeError("A statement's value is neither text nor bytes once written for its type.");
  };

  /** Runs a statement; nothing else is at work in the engine. `schema` is its transaction's, if it is in one. */
  async function run(
    schema: { changed: boolean } | null,
    text: string,
    params: unknown[] = [],
    options?: QueryOptions,
  ): Promise<Results> {
    const { bind, describe, execute } = serialize;
    const asked = { query: text, params, queryOptions: options };
    let told: messages.BackendMessage[];
    if (params.length === 0) {
      const parsed = serialize.parse({ text });
      told = await trip(asked, parsed, bind(), describe({ type: "P" }), execute());
    } else {
      const { name, described } = await prepared(asked, text, !schema?.changed);
      const types = parse.parseDescribeStatementResults(described);
      const values = params.map((value, index) => written(value, types[index]));
      told = [...described, ...(await trip(asked, bind({ statement: name, values }), execute()))];
    }
    if (told.some((each) => "text" in each && CHANGES_SCHEMA.test(String(each.text)))) {
      // Nor is anything kept until the transaction ends: rolled back, it brings the old ones back.
      if (schema) schema.changed = true;
      forget(() => true);
    }
    // Before a parser may fail: what was written is written.
    if (!schema) await client.syncToFs();
    const parsers = Object.assign(Object.create(client.parsers), options?.parsers);
    return parse.parseResults(told, parsers, { rowMode: options?.rowMode })[0] as Results;
  }

  /** The `query` of `target`, the client or a transaction; one that ended says so itself. */
  const queryOf = (target: PGlite | Transaction, schema: { changed: boolean } | null) =>
    (async (text, params, options) =>
      target.closed ||
      Object.keys(options ?? {}).some((key) => key !== "rowMode" && key !== "parsers")
        ? target.query(text, params, options)
        : client.runExclusive(() => run(schema, text, params, options))) as Query;

  // One queue for all, which each joins as it is asked: PGlite's own calls join its queue some steps later.
  const turns = new Mutex();
  const inTurn = async <T>(work: () => Promise<T>): Promise<T> => {
    let onDisk: Promise<void> | undefined;
    try {
      return await turns.runExclusive(async () => {
        await held?.();
        try {
          return await work();
        } finally {
          onDisk = saved?.();
        }
      });
    } finally {
      // The next has its turn meanwhile. An error too may tell of what others saved.
      await onDisk;
    }
  };
  await inTurn(() => client.exec("set plan_cache_mode = force_custom_plan"));
  const query = queryOf(client, null);
  return {
    query: ((...asked) => inTurn(() => query(...asked))) as Query,
    exec: (...asked) => inTurn(() => client.exec(...asked)),
    transaction: (work) =>
      inTurn(() => client.transaction((tx) => work({ query: queryOf(tx, { changed: false }) }))),
    close: () =>
      turns.runExclusive(async () => {
        try {
          await held?.();
        } catch {
          // The files are another process's, which takes up their log. PGlite lets go of its own only by
          // writing: it keeps them until this process ends, which it is about to.
          return;
        }
        await client.close();
        await closed?.();
      }),
    onNotification: (listener) => client.onNotification(listener),
  };
}
