import { createServer, type Server, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import {
  COLLATION,
  longText,
  shortText,
  type TdsType,
  type TdsValue,
  typeInfo,
  typeOf,
  valueBytes,
} from "./tds-types.ts";

/**
 * A stand-in for SQL Server that speaks TDS 7.4 as [MS-TDS] lays it out,
 * as far as Novi's driver and its client use it: the pre-login and its TLS,
 * signing in (and being sent on to another server), batches and
 * `sp_executesql` with their values, `sp_describe_first_result_set`,
 * transactions, the reset of a session, and attention.
 *
 * It knows no SQL: a test says what each statement answers (`answers`), and
 * the stand-in does what a server does around it. It refuses what a server
 * does of a statement's values: one it names and nobody declared, one
 * declared and not given, and one given and not declared. Past a server, it
 * refuses a value sent in another type than it is declared as, which a
 * server converts, and a statement declared otherwise than it was described.
 *
 * What it does is written from Microsoft's documents, not seen of a server:
 * it checks that the driver does as they say, and says nothing of what SQL
 * Server does.
 */

/** An error as the server sends one. */
export interface TdsError {
  number: number;
  message: string;
  /** Its severity; from 20 on, the server ends the connection. */
  severity?: number;
}

export interface TdsColumn {
  name: string | null;
  /** The type as SQL Server writes it, with a collation where it has one. */
  type: string;
}

/** What a statement answers. */
export interface TdsAnswer {
  columns?: readonly TdsColumn[];
  /** The columns it is described with, where what it reads was changed before it ran. */
  described?: readonly TdsColumn[];
  rows?: Iterable<readonly TdsValue[]>;
  /** How long it works before it sends anything, unless it is stopped. */
  works?: number;
  /** An error it ends with, after its rows. */
  error?: TdsError | readonly TdsError[];
  /** A second result after the first. */
  more?: TdsAnswer;
}

/** A statement the stand-in was sent. */
export interface TdsAsked {
  kind: "batch" | "statement" | "describe";
  text: string;
  /** Its values by name, without `@`. */
  values: ReadonlyMap<string, unknown>;
  /** Its declarations, as sent. */
  declared: string | null;
  session: number;
}

/** A sign-in, as it was sent. */
export interface TdsLogin {
  user: string;
  password: string;
  database: string;
  app: string;
  server: string;
  readOnly: boolean;
  encrypted: boolean;
}

/** What a session holds, for a test to look at. */
export interface TdsSession {
  id: number;
  settings: ReadonlyMap<string, string>;
  inTransaction: boolean;
  /** The label the session's run set (`SET CONTEXT_INFO`), while a statement runs. */
  running: string | null;
  /** Rows sent of the statement that runs. */
  sent: number;
}

export interface TdsOptions {
  answers(asked: TdsAsked): TdsAnswer | null;
  /** Errors a sign-in is refused with; none lets it in. */
  refuses?: (login: TdsLogin) => readonly TdsError[];
  /** Where a sign-in is sent on to. */
  sendsOnTo?: { host: string; port: number };
  /** TLS's certificate and key. Without them the server offers no encryption. */
  tls?: { cert: string; key: string };
  /** Whether it answers a request to stop: a server that does not, to test the wait for it. */
  ignoresAttention?: boolean;
  /** How long it takes to answer a sign-in, in milliseconds. */
  loginTakes?: number;
  /** Whether it takes connections and says nothing on them. */
  silent?: boolean;
  /** What it is sent and never answers, by its text. */
  neverAnswers?: (text: string) => boolean;
}

export interface TdsStandIn {
  port: number;
  asked: TdsAsked[];
  logins: TdsLogin[];
  /** Requests to stop received. */
  attentions(): number;
  sessions(): readonly TdsSession[];
  /** Ends every connection, as a server that goes away does. */
  drop(): void;
  stop(): Promise<void>;
}

const MESSAGE = { batch: 1, rpc: 3, result: 4, attention: 6, login: 0x10, prelogin: 0x12 } as const;
const HEADER = 8;
const DONE = { more: 1, error: 2, count: 0x10, attention: 0x20 } as const;
/** What a packet's status says: the message's last, one to be ignored, and one that resets the session first. */
const STATUS = { last: 1, ignore: 2, reset: 8 } as const;
/** How much is written to a connection at once. */
const WRITE_BYTES = 32 * 1024;

const u16 = (value: number) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

const errorToken = (error: TdsError, kind = 0xaa): Buffer => {
  const body = Buffer.concat([
    u32(error.number),
    Buffer.from([1, error.severity ?? 16]),
    longText(error.message),
    shortText("stand-in"),
    shortText(""),
    u32(1),
  ]);
  return Buffer.concat([Buffer.from([kind]), u16(body.length), body]);
};

const change = (type: number, next: Buffer, before: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from([type]), next, before]);
  return Buffer.concat([Buffer.from([0xe3]), u16(body.length), body]);
};
const NOTHING = Buffer.from([0]);
const TRANSACTION = Buffer.from([8, 1, 0, 0, 0, 0, 0, 0, 0]);

const done = (token: number, status: number, rows = 0): Buffer => {
  const bytes = Buffer.alloc(13);
  bytes[0] = token;
  bytes.writeUInt16LE(status, 1);
  bytes.writeUInt16LE(0xc1, 3);
  bytes.writeBigUInt64LE(BigInt(rows), 5);
  return bytes;
};

const columnsToken = (columns: readonly { name: string | null; type: TdsType }[]): Buffer =>
  Buffer.concat([
    Buffer.from([0x81]),
    u16(columns.length),
    ...columns.flatMap(({ name, type }) => [u32(0), u16(1), typeInfo(type), shortText(name ?? "")]),
  ]);

/** A value as it was sent: its type as SQL Server writes it, and it. */
interface Given {
  type: string;
  value: unknown;
}

/** Reads a request's parts, one after the other. */
class Reader {
  at = 0;
  readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  take(length: number): Buffer {
    const part = this.bytes.subarray(this.at, this.at + length);
    if (part.length < length) throw new Error("A request ended in the middle.");
    this.at += length;
    return part;
  }
  u8 = () => this.take(1).readUInt8();
  u16 = () => this.take(2).readUInt16LE();
  u32 = () => this.take(4).readUInt32LE();
  shortText = () => this.take(this.u8() * 2).toString("ucs2");
  get more(): boolean {
    return this.at < this.bytes.length;
  }

  /** Text or bytes, in one length or in pieces. */
  #long(max: boolean): Buffer | null {
    if (!max) {
      const length = this.u16();
      return length === 0xffff ? null : this.take(length);
    }
    const length = this.take(8).readBigUInt64LE();
    if (length === 0xffffffffffffffffn) return null;
    const parts: Buffer[] = [];
    for (let piece = this.u32(); piece > 0; piece = this.u32()) parts.push(this.take(piece));
    return Buffer.concat(parts);
  }

  /** A parameter's value, and the type it is sent as. */
  value(): Given {
    const type = this.u8();
    switch (type) {
      case 0xe7: {
        const length = this.u16();
        this.take(5);
        const value = this.#long(length === 0xffff)?.toString("ucs2") ?? null;
        return { type: `nvarchar(${length === 0xffff ? "max" : length / 2})`, value };
      }
      case 0xa5: {
        const length = this.u16();
        const bytes = this.#long(length === 0xffff);
        const value = bytes === null ? null : Buffer.from(bytes);
        return { type: `varbinary(${length === 0xffff ? "max" : length})`, value };
      }
      case 0x26: {
        const type = this.u8() === 8 ? "bigint" : "int";
        const length = this.u8();
        if (length === 0) return { type, value: null };
        const bytes = this.take(length);
        const value = length === 8 ? bytes.readBigInt64LE() : bytes.readIntLE(0, length);
        return { type, value };
      }
      case 0x68: {
        this.u8();
        return { type: "bit", value: this.u8() === 0 ? null : this.u8() === 1 };
      }
      case 0x6d: {
        this.u8();
        return { type: "float", value: this.u8() === 0 ? null : this.take(8).readDoubleLE() };
      }
      default:
        throw new Error(`The stand-in for SQL Server reads no parameter of type ${type}.`);
    }
  }
}

/** A batch's or a call's bytes past the headers before it. */
const afterHeaders = (bytes: Buffer): Buffer => bytes.subarray(bytes.readUInt32LE(0));

/** The passwords of a sign-in are not encrypted: each byte has its halves swapped and its bits turned. */
const password = (bytes: Buffer): string =>
  Buffer.from(
    bytes.map((byte) => {
      const turned = byte ^ 0xa5;
      return ((turned << 4) | (turned >> 4)) & 0xff;
    }),
  ).toString("ucs2");

function readLogin(bytes: Buffer, encrypted: boolean): TdsLogin {
  const part = (at: number) => {
    const from = bytes.readUInt16LE(at);
    return bytes.subarray(from, from + bytes.readUInt16LE(at + 2) * 2);
  };
  return {
    user: part(40).toString("ucs2"),
    password: password(part(44)),
    app: part(48).toString("ucs2"),
    server: part(52).toString("ucs2"),
    database: part(68).toString("ucs2"),
    readOnly: ((bytes[26] ?? 0) & 0x20) !== 0,
    encrypted,
  };
}

/** The columns `sp_describe_first_result_set` answers with that Novi reads, among others it does not. */
const DESCRIPTION: readonly TdsColumn[] = [
  { name: "is_hidden", type: "bit" },
  { name: "column_ordinal", type: "int" },
  { name: "name", type: "nvarchar(128)" },
  { name: "is_nullable", type: "bit" },
  { name: "system_type_id", type: "int" },
  { name: "system_type_name", type: "nvarchar(256)" },
  { name: "collation_name", type: "nvarchar(128)" },
  { name: "user_type_schema", type: "nvarchar(128)" },
  { name: "user_type_name", type: "nvarchar(128)" },
];

const ASSEMBLED = new Set(["geography", "geometry", "hierarchyid"]);

function description(columns: readonly TdsColumn[]): TdsAnswer {
  return {
    columns: DESCRIPTION,
    rows: columns.map(({ name, type }, index) => {
      const [, own = type, collation = null] = /^(.*?)(?:\s+collate\s+(\w+))?$/i.exec(type) ?? [];
      const assembled = ASSEMBLED.has(typeOf(own).name);
      return [
        false,
        index + 1,
        name,
        true,
        assembled ? 240 : 0,
        assembled ? null : own,
        collation,
        assembled ? "sys" : null,
        assembled ? typeOf(own).name : null,
      ];
    }),
  };
}

/** The types of a statement's declarations (`@p1 int, @p2 nvarchar(max)`), by name. */
const declaredTypes = (declared: string | null): Map<string, string> =>
  new Map(
    [...(declared ?? "").matchAll(/@(\w+) (\w+(?:\(\w+\))?)/g)].map(([, name = "", type = ""]) => [
      name,
      type.toLowerCase(),
    ]),
  );

/** What a server refuses of the values a statement names: what it has no declaration of. */
function undeclared(text: string, types: ReadonlyMap<string, string>): TdsError | null {
  // Not in a string, a quoted name, or a comment; `@@` names what the server keeps.
  const own = text.replace(/'(?:[^']|'')*'|"[^"]*"|\[(?:[^\]]|\]\])*\]|--.*|@@\w+/g, " ");
  const missing = [...own.matchAll(/@(\w+)/g)].find(([, name = ""]) => !types.has(name))?.[1];
  return missing === undefined
    ? null
    : { number: 137, message: `Must declare the scalar variable "@${missing}".`, severity: 15 };
}

/** What a server refuses of the values given with a statement, and what the driver must not send. */
function misgiven(
  types: ReadonlyMap<string, string>,
  given: ReadonlyMap<string, Given>,
): TdsError | null {
  for (const [name] of types) {
    if (!given.has(name)) {
      return {
        number: 8178,
        message: `The parameterized query expects the parameter '@${name}', which was not supplied.`,
      };
    }
  }
  for (const [name, { type }] of given) {
    const declared = types.get(name);
    if (declared === undefined) {
      return { number: 8145, message: `@${name} is not a parameter for the statement.` };
    }
    if (declared !== type) {
      return {
        number: 8114,
        message: `Stand-in: @${name} is declared ${declared} and was sent as ${type}.`,
      };
    }
  }
  return null;
}

/** One connection: its bytes in and out, in the clear or in TLS, and its session. */
class Peer {
  readonly #socket: Socket;
  readonly #options: TdsOptions;
  /** The declarations each statement was described with. */
  readonly #described = new Map<string, string>();
  readonly #standIn: { asked: TdsAsked[]; logins: TdsLogin[]; attention(): void };
  /** What the client reads: the socket, or TLS over it. */
  #out: Duplex;
  #secure: { inner: Duplex; tls: TLSSocket; wrapped: boolean; waiting: Buffer[] } | null = null;
  /** What arrived and is not yet a whole packet; within TLS, of what it carries. */
  #raw = Buffer.alloc(0);
  #clear = Buffer.alloc(0);
  #message: Buffer[] = [];
  #ignored = false;
  #work: Promise<void> = Promise.resolve();
  #busy = false;
  /** Whether the client asked for the statement to stop. */
  #stopping = false;
  #wake: (() => void) | null = null;
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #packet = 4096;
  settings = new Map<string, string>();
  inTransaction = false;
  running: string | null = null;
  sent = 0;
  readonly id: number;

  constructor(
    id: number,
    socket: Socket,
    options: TdsOptions,
    standIn: { asked: TdsAsked[]; logins: TdsLogin[]; attention(): void },
  ) {
    this.id = id;
    this.#socket = socket;
    this.#out = socket;
    this.#options = options;
    this.#standIn = standIn;
    if (options.silent !== true) socket.on("data", (bytes) => this.#arrive(bytes));
    socket.on("error", () => undefined);
    socket.on("close", () => this.#wakeUp());
  }

  close(): void {
    this.#socket.destroy();
  }

  #wakeUp(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  /** The label of the run the session is at (`SET CONTEXT_INFO`). */
  get #label(): string {
    return Buffer.from((this.settings.get("CONTEXT_INFO") ?? "0x").slice(2), "hex").toString();
  }

  #arrive(bytes: Buffer): void {
    const secure = this.#secure;
    if (secure === null) {
      this.#clear = Buffer.concat([this.#clear, bytes]);
      this.#packets();
      return;
    }
    if (!secure.wrapped) {
      secure.inner.push(bytes);
      return;
    }
    // While TLS is agreed on, each side's part of it travels in pre-login packets.
    this.#raw = Buffer.concat([this.#raw, bytes]);
    while (this.#raw.length >= HEADER) {
      if (this.#raw[0] !== MESSAGE.prelogin) {
        secure.wrapped = false;
        secure.inner.push(this.#raw);
        this.#raw = Buffer.alloc(0);
        return;
      }
      const length = this.#raw.readUInt16BE(2);
      if (this.#raw.length < length) return;
      secure.inner.push(this.#raw.subarray(HEADER, length));
      this.#raw = this.#raw.subarray(length);
    }
  }

  /** Reads the packets that have arrived, and answers each message once its last has. */
  #packets(): void {
    while (this.#clear.length >= HEADER) {
      const type = this.#clear.readUInt8(0);
      const status = this.#clear.readUInt8(1);
      const length = this.#clear.readUInt16BE(2);
      if (this.#clear.length < length) return;
      this.#message.push(this.#clear.subarray(HEADER, length));
      this.#clear = this.#clear.subarray(length);
      if ((status & STATUS.ignore) !== 0) this.#ignored = true;
      if ((status & STATUS.last) === 0) {
        if ((status & STATUS.reset) !== 0) this.#message.unshift(RESET);
        continue;
      }
      const parts = this.#message;
      this.#message = [];
      const reset = (status & STATUS.reset) !== 0 || parts[0] === RESET;
      const bytes = Buffer.concat(parts.filter((part) => part !== RESET));
      const ignored = this.#ignored;
      this.#ignored = false;
      if (type === MESSAGE.attention) {
        this.#attention();
        continue;
      }
      this.#work = this.#work
        .then(() => this.#answer(type, bytes, reset, ignored))
        .catch((error: unknown) => {
          if (!this.#socket.destroyed) this.#socket.destroy(error as Error);
        });
    }
  }

  /** Told to stop: what runs ends its answer, and a message of its own says the request was read. */
  #attention(): void {
    this.#standIn.attention();
    if (this.#options.ignoresAttention === true) return;
    if (this.#busy) {
      this.#stopping = true;
      this.#wakeUp();
    }
    this.#work = this.#work.then(async () => {
      this.#stopping = false;
      this.#write(done(0xfd, DONE.attention));
      await this.#flush(true);
    });
  }

  async #answer(type: number, bytes: Buffer, reset: boolean, ignored: boolean): Promise<void> {
    if (type === MESSAGE.prelogin) return this.#prelogin(bytes);
    if (type === MESSAGE.login) return this.#login(bytes);
    this.#busy = true;
    try {
      if (reset) {
        this.settings.clear();
        if (this.inTransaction) this.#write(change(10, NOTHING, TRANSACTION));
        this.inTransaction = false;
        this.#write(change(18, NOTHING, NOTHING));
      }
      if (ignored) this.#write(done(0xfd, DONE.error));
      else if (type === MESSAGE.batch) await this.#batch(afterHeaders(bytes).toString("ucs2"));
      else if (type === MESSAGE.rpc) await this.#call(new Reader(afterHeaders(bytes)));
      else throw new Error(`The stand-in for SQL Server answers no message of type ${type}.`);
      await this.#flush(true);
    } finally {
      this.#busy = false;
      this.running = null;
    }
  }

  async #prelogin(bytes: Buffer): Promise<void> {
    const tls = this.#options.tls;
    // The client's `ENCRYPTION` option (1): on, off, not supported, or required.
    let asked = 2;
    for (let at = 0; bytes[at] !== 0xff && at < bytes.length; at += 5) {
      if (bytes[at] === 1) asked = bytes[bytes.readUInt16BE(at + 1)] ?? 2;
    }
    const wants = asked === 1 || asked === 3;
    const answer = tls !== undefined && wants ? 1 : 2;
    const options: [number, Buffer][] = [
      [0, Buffer.from([16, 0, 0x10, 0x45, 0, 0])],
      [1, Buffer.from([answer])],
      [2, NOTHING],
      [4, NOTHING],
    ];
    let offset = options.length * 5 + 1;
    const heads = options.map(([option, data]) => {
      const head = Buffer.alloc(5);
      head[0] = option;
      head.writeUInt16BE(offset, 1);
      head.writeUInt16BE(data.length, 3);
      offset += data.length;
      return head;
    });
    this.#write(Buffer.concat([...heads, Buffer.from([0xff]), ...options.map(([, data]) => data)]));
    await this.#flush(true);
    if (tls !== undefined && answer === 1) this.#encrypt(tls);
  }

  /** Goes on in TLS, whose first messages travel in pre-login packets. */
  #encrypt({ cert, key }: { cert: string; key: string }): void {
    const waiting: Buffer[] = [];
    const inner = new Duplex({
      read: () => undefined,
      write: (chunk: Buffer, _encoding, callback) => {
        if (this.#secure?.wrapped !== true) {
          if (this.#socket.destroyed || this.#socket.write(chunk)) callback();
          else this.#socket.once("drain", callback);
          return;
        }
        waiting.push(chunk);
        // A flight of the handshake is one message, whatever pieces TLS writes it in.
        if (waiting.length === 1) {
          setImmediate(() => {
            this.#socket.write(
              framed(MESSAGE.prelogin, Buffer.concat(waiting.splice(0)), 4096, true),
            );
          });
        }
        callback();
      },
    });
    const tls = new TLSSocket(inner, { isServer: true, cert, key, maxVersion: "TLSv1.2" });
    tls.on("error", () => this.#socket.destroy());
    tls.on("data", (bytes: Buffer) => {
      this.#clear = Buffer.concat([this.#clear, bytes]);
      this.#packets();
    });
    this.#secure = { inner, tls, wrapped: true, waiting };
    this.#out = tls;
  }

  async #login(bytes: Buffer): Promise<void> {
    const login = readLogin(bytes, this.#secure !== null);
    this.#standIn.logins.push(login);
    if (this.#options.loginTakes !== undefined) await this.#rest(this.#options.loginTakes);
    const refused = this.#options.refuses?.(login) ?? [];
    if (refused.length > 0) {
      for (const error of refused) this.#write(errorToken({ severity: 14, ...error }));
      this.#write(done(0xfd, DONE.error));
      await this.#flush(true);
      this.#out.end();
      return;
    }
    const name = shortText("Microsoft SQL Server");
    const body = Buffer.concat([
      Buffer.from([1, 0x74, 0, 0, 4]),
      name,
      Buffer.from([16, 0, 0x10, 0x45]),
    ]);
    this.#write(change(1, shortText(login.database), shortText("master")));
    this.#write(change(7, Buffer.concat([Buffer.from([5]), COLLATION]), NOTHING));
    this.#write(Buffer.concat([Buffer.from([0xad]), u16(body.length), body]));
    const sent = this.#options.sendsOnTo;
    if (sent !== undefined) {
      const port = Buffer.from([0, sent.port & 0xff, sent.port >> 8]);
      const target = Buffer.concat([port, longText(sent.host)]);
      this.#write(change(20, Buffer.concat([u16(target.length), target]), u16(0)));
    } else {
      this.#packet = 8000;
      this.#write(change(4, shortText("8000"), shortText("4096")));
    }
    this.#write(done(0xfd, 0));
    await this.#flush(true, 4096);
  }

  /** Waits as long as the client does where a test has it never answer `text`; whether it was. */
  async #unanswered(text: string): Promise<boolean> {
    if (this.#options.neverAnswers?.(text) !== true) return false;
    await this.#rest(NEVER_MS);
    this.#write(done(0xfd, DONE.error));
    return true;
  }

  /** A batch of the driver's own: settings, and the transaction around a run. */
  async #batch(text: string): Promise<void> {
    this.#ask({ kind: "batch", text, values: new Map(), declared: null });
    if (await this.#unanswered(text)) return;
    for (const line of text.split("\n")) {
      const [, name, value] = /^\s*set (\w+)\s+(.*?);?\s*$/i.exec(line) ?? [];
      if (name !== undefined && value !== undefined) this.settings.set(name.toUpperCase(), value);
      if (/^\s*BEGIN TRANSACTION/i.test(line)) {
        this.inTransaction = true;
        this.#write(change(8, TRANSACTION, NOTHING));
      }
      if (/ROLLBACK/i.test(line) && this.inTransaction) {
        this.inTransaction = false;
        this.#write(change(10, NOTHING, TRANSACTION));
      }
    }
    this.#write(done(0xfd, 0));
  }

  #ask(asked: Omit<TdsAsked, "session">): TdsAsked {
    const whole = { ...asked, session: this.id };
    this.#standIn.asked.push(whole);
    return whole;
  }

  /** A call: a statement with its values, or the description of one. */
  async #call(reader: Reader): Promise<void> {
    const length = reader.u16();
    const procedure =
      length === 0xffff
        ? reader.u16()
        : reader
            .take(length * 2)
            .toString("ucs2")
            .toLowerCase();
    reader.u16();
    const given = new Map<string, Given>();
    while (reader.more) {
      const name = reader.shortText().replace(/^@/, "");
      reader.u8();
      given.set(name, reader.value());
    }
    const described = procedure === "sys.sp_describe_first_result_set";
    // `sp_executesql`, by its number.
    if (!described && procedure !== 10) {
      throw new Error(`The stand-in has no procedure ${procedure}.`);
    }
    const [statement, declarations] = described ? ["tsql", "params"] : ["statement", "params"];
    const text = String(given.get(statement)?.value);
    const params = given.get(declarations)?.value;
    const declared = typeof params === "string" ? params : null;
    given.delete(statement);
    given.delete(declarations);
    const asked = this.#ask({
      kind: described ? "describe" : "statement",
      text,
      values: new Map([...given].map(([name, { value }]) => [name, value])),
      declared,
    });
    if (await this.#unanswered(text)) return;
    const types = declaredTypes(declared);
    const refused = undeclared(text, types) ?? (described ? null : misgiven(types, given));
    if (refused !== null) {
      await this.#result({ error: refused });
      return;
    }
    const answer = this.#options.answers(asked) ?? UNKNOWN;
    if (!described) {
      const before = this.#described.get(text);
      const unlike = before !== undefined && before !== [...types].join();
      await this.#result(unlike ? { error: UNLIKE } : answer);
      return;
    }
    this.#described.set(text, [...types].join());
    const columns = answer.described ?? answer.columns;
    // Only what stops a statement from being understood stops its description.
    await this.#result(
      columns === undefined ? { error: answer.error ?? [] } : description(columns),
    );
  }

  /** Sends what a statement answers, until it ends or is stopped. */
  async #result(answer: TdsAnswer): Promise<void> {
    this.running = this.#label;
    this.sent = 0;
    if (answer.works !== undefined) await this.#rest(answer.works);
    if (this.#stopping) {
      this.#write(done(0xfe, DONE.error));
      return;
    }
    if (answer.columns !== undefined) {
      const columns = answer.columns.map(({ name, type }) => ({ name, type: typeOf(type) }));
      const textSize = Number(this.settings.get("TEXTSIZE") ?? 2_147_483_647);
      this.#write(columnsToken(columns));
      for (const row of answer.rows ?? []) {
        this.#write(ROW);
        for (let index = 0; index < columns.length; index++) {
          const type = columns[index]?.type as TdsType;
          for (const part of valueBytes(row[index] ?? null, type, textSize)) {
            this.#write(part);
            if (this.#pendingBytes >= WRITE_BYTES) await this.#flush(false);
          }
        }
        this.sent++;
        if (this.#stopping || this.#socket.destroyed) break;
      }
      if (this.#stopping || this.#socket.destroyed) {
        this.#write(done(0xfe, DONE.error));
        return;
      }
      this.#write(done(0xff, DONE.count | DONE.more, this.sent));
    }
    const errors = answer.error === undefined ? [] : [answer.error].flat();
    for (const error of errors) this.#write(errorToken(error));
    if (answer.more !== undefined && errors.length === 0) {
      await this.#result(answer.more);
      return;
    }
    if (errors.length === 0) this.#write(Buffer.from([0x79, 0, 0, 0, 0]));
    this.#write(done(0xfe, errors.length > 0 ? DONE.error : 0));
    if (errors.some((error) => (error.severity ?? 16) >= 20)) {
      await this.#flush(true);
      this.#out.end();
    }
  }

  /** Waits `ms`, or until the client asks to stop or is gone. */
  #rest(ms: number): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#wakeUp(), ms);
      this.#wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  #write(bytes: Buffer): void {
    this.#pending.push(bytes);
    this.#pendingBytes += bytes.length;
  }

  /** Sends what was written in packets, the message's last where `last`, and waits for the client to read. */
  async #flush(last: boolean, packet = this.#packet): Promise<void> {
    const bytes = Buffer.concat(this.#pending);
    this.#pending = [];
    this.#pendingBytes = 0;
    if (this.#socket.destroyed) return;
    const goesOn = this.#out.write(framed(MESSAGE.result, bytes, packet, last));
    if (goesOn) return;
    await new Promise<void>((resolve) => {
      const settle = () => {
        this.#out.removeListener("drain", settle);
        this.#socket.removeListener("close", settle);
        resolve();
      };
      this.#out.once("drain", settle);
      this.#socket.once("close", settle);
    });
  }
}

const RESET = Buffer.alloc(0);
/** Longer than any test waits. */
const NEVER_MS = 2 ** 31 - 1;
const UNLIKE: TdsError = {
  number: 8144,
  message: "Stand-in: the statement was described with other declarations than it was run with.",
};
const ROW = Buffer.from([0xd1]);
const UNKNOWN: TdsAnswer = { error: { number: 208, message: "Invalid object name 'missing'." } };

/** A message's bytes in packets of at most `most` bytes, each with its header. */
function framed(type: number, bytes: Buffer, most: number, last: boolean): Buffer {
  const room = most - HEADER;
  const packets: Buffer[] = [];
  for (let from = 0; from < bytes.length || (last && packets.length === 0); from += room) {
    const part = bytes.subarray(from, from + room);
    const header = Buffer.alloc(HEADER);
    header[0] = type;
    header[1] = last && from + room >= bytes.length ? STATUS.last : 0;
    header.writeUInt16BE(part.length + HEADER, 2);
    packets.push(header, part);
  }
  return Buffer.concat(packets);
}

/** Starts the stand-in on a port of this machine's own. */
export async function startTds(options: TdsOptions): Promise<TdsStandIn> {
  const asked: TdsAsked[] = [];
  const logins: TdsLogin[] = [];
  let attentions = 0;
  let next = 50;
  const peers = new Set<Peer>();
  const server: Server = createServer((socket) => {
    socket.setNoDelay(true);
    const peer = new Peer(next++, socket, options, {
      asked,
      logins,
      attention: () => {
        attentions++;
      },
    });
    peers.add(peer);
    socket.on("close", () => peers.delete(peer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port to listen on.");
  const drop = () => {
    for (const peer of peers) peer.close();
  };
  return {
    port: address.port,
    asked,
    logins,
    attentions: () => attentions,
    sessions: () => [...peers],
    drop,
    stop: () => {
      drop();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
