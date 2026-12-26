import { type AddressInfo, createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import type { TestCertificate } from "./certificate.ts";

/**
 * A directory of Novi's own, for tests and walkthroughs: the few messages
 * of LDAP (RFC 4511) a sign-in needs, read and written here byte by byte,
 * not by the library under test, and answered as strictly as a real one
 * does. It listens on a loopback port of its own.
 *
 * - A bind is taken only with the entry's own password. One with a name
 *   and no password is refused, as directories are told to; `misbehave`
 *   makes it answer success, as many still do.
 * - Wrong passwords are counted for each entry and lock it (`lockAfter`),
 *   whatever password comes after.
 * - Only its service account may search, or anyone where `anonymous`.
 * - Every request is kept as it arrived, for tests to read.
 */

export type Value = string | Buffer;

export interface DirectoryEntry {
  dn: string;
  /** Absent for an entry nobody signs in as. */
  password?: string;
  /** By the names the directory spells. */
  attributes: Record<string, Value[]>;
}

/** A filter as it arrived: an equality's value is its bytes. */
export type SentFilter =
  | { and: SentFilter[] }
  | { or: SentFilter[] }
  | { not: SentFilter }
  | { equal: [attribute: string, value: Buffer] }
  | { present: string };

/** Ways to answer wrongly, or unhelpfully; each is off until set. */
export interface DirectoryMisbehaviour {
  /** Answers success to a bind with a name and no password. */
  emptyPasswords?: boolean;
  /** Gives entries without their names, and answers success to a bind without one. */
  nameless?: boolean;
  /** Waits this long before each answer, in milliseconds. */
  delayMs?: number;
  /** Never answers a request of this kind. */
  silentOn?: "bind" | "search" | "starttls";
  /** Sends half of its answer to one and closes the connection; `their bind` is any but the service account's. */
  breaksOn?: "bind" | "their bind" | "search";
  /** Answers with a referral to this address: in place of an answer, or beside the entries. */
  referral?: { to: string; for: "bind" | "search" | "beside" };
  /** The result code of every search, in place of an answer. */
  searchCode?: number;
  /** The result code of a bind as anyone but the service account. */
  bindCode?: number;
  /** Answers a search with entries that never end. */
  endless?: boolean;
  /** Answers a search with bytes that are no message. */
  garbage?: boolean;
  /** Sends a bind's success in the clear right after agreeing to StartTLS. */
  injects?: boolean;
  /** Does not offer StartTLS. */
  noStartTls?: boolean;
}

/**
 * What a password policy says of an entry's right password, to a bind that
 * asks. Of a locked account that it refuses, it says so whatever the
 * password: it never looks at it, nor counts a wrong one.
 */
export interface PasswordPolicy {
  /** The policy's own code (`changeAfterReset` is 2, `passwordExpired` 0, `accountLocked` 1). */
  error?: number;
  /** How many more binds an expired password has. */
  grace?: number;
  /** In how many seconds it expires. */
  expiresIn?: number;
  /** Refuses the bind besides, as a wrong password is refused. */
  refuses?: boolean;
}

export interface SentBind {
  dn: string;
  password: string;
  encrypted: boolean;
}

export interface SentSearch {
  base: string;
  scope: "base" | "one" | "sub";
  filter: SentFilter;
  attributes: string[];
  /** Who the connection was bound as: the entry's name, or empty. */
  as: string;
  encrypted: boolean;
}

export interface TestDirectory {
  port: number;
  entries: DirectoryEntry[];
  misbehave: DirectoryMisbehaviour;
  /** Wrong passwords in a row that lock an entry; never when null. */
  lockAfter: number | null;
  /** Wrong passwords so far by entry, in lower case. */
  failures: Map<string, number>;
  /** What its password policy says by entry, in lower case; nothing where there is none. */
  policies: Map<string, PasswordPolicy>;
  binds: SentBind[];
  searches: SentSearch[];
  /** Everything it received that was not encrypted, one connection after another. */
  clear: Buffer[];
  /** How many connections it took. */
  connections: number;
  /** Connections open now. */
  open(): number;
  /** Forgets what was sent and counted, and behaves again. */
  reset(): void;
  close(): Promise<void>;
}

// --- BER, the little of it LDAP uses -----------------------------------

interface Element {
  tag: number;
  body: Buffer;
}

/** The element at the start of `bytes` and what follows it, or null while it is not all there. */
function element(bytes: Buffer): { first: Element; rest: Buffer; size: number } | null {
  const tag = bytes[0];
  const short = bytes[1];
  if (tag === undefined || short === undefined) return null;
  let length = short;
  let start = 2;
  if (short & 0x80) {
    const count = short & 0x7f;
    if (count === 0 || count > 4) throw new Error("This length is not one LDAP allows.");
    if (bytes.length < 2 + count) return null;
    length = bytes.readUIntBE(2, count);
    start = 2 + count;
  }
  const size = start + length;
  if (bytes.length < size) return null;
  return { first: { tag, body: bytes.subarray(start, size) }, rest: bytes.subarray(size), size };
}

/** Every element of a constructed one's body. */
function parts(body: Buffer): Element[] {
  const all: Element[] = [];
  let rest = body;
  while (rest.length > 0) {
    const next = element(rest);
    if (!next) throw new Error("An element runs past the end of the one it is in.");
    all.push(next.first);
    rest = next.rest;
  }
  return all;
}

const integer = ({ body }: Element) => body.readIntBE(0, body.length);

export function encode(tag: number, ...bodies: (Buffer | string)[]): Buffer {
  const body = Buffer.concat(
    bodies.map((each) => (typeof each === "string" ? Buffer.from(each) : each)),
  );
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([Buffer.from([tag, 0x84]), length, body]);
}

function encodeInteger(tag: number, value: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeInt32BE(value);
  return encode(tag, body);
}

// --- The protocol's messages --------------------------------------------

const OP = {
  bind: 0x60,
  bound: 0x61,
  unbind: 0x42,
  search: 0x63,
  entry: 0x64,
  done: 0x65,
  reference: 0x73,
  extended: 0x77,
  extendedDone: 0x78,
} as const;

const START_TLS = "1.3.6.1.4.1.1466.20037";
const PAGED = "1.2.840.113556.1.4.319";
/** The control of draft-behera-ldap-password-policy, 6. */
const POLICY = "1.3.6.1.4.1.42.2.27.8.5.1";
/** What it says there of a locked account. */
const ACCOUNT_LOCKED = 1;

const message = (id: number, operation: Buffer, controls?: Buffer) =>
  encode(0x30, encodeInteger(0x02, id), operation, ...(controls ? [encode(0xa0, controls)] : []));

/** A result: its code, and a text that a directory would write, which no one may repeat. */
const result = (tag: number, code: number, extra: Buffer[] = []) =>
  encode(tag, encode(0x0a, Buffer.from([code])), encode(0x04), encode(0x04, SECRET_TEXT), ...extra);

/** A policy's answer beside a bind's result. */
function policyControl({ error, grace, expiresIn }: PasswordPolicy): Buffer {
  const warning =
    grace !== undefined
      ? [encode(0xa0, encodeInteger(0x81, grace))]
      : expiresIn !== undefined
        ? [encode(0xa0, encodeInteger(0x80, expiresIn))]
        : [];
  const marked = error === undefined ? [] : [encode(0x81, Buffer.from([error]))];
  return encode(0x30, encode(0x04, POLICY), encode(0x04, encode(0x30, ...warning, ...marked)));
}

/** What this directory says beside every result: nothing of it may reach a person or a log. */
export const SECRET_TEXT = "the directory's own words, for no one to repeat";

function readFilter({ tag, body }: Element): SentFilter {
  switch (tag) {
    case 0xa0:
      return { and: parts(body).map(readFilter) };
    case 0xa1:
      return { or: parts(body).map(readFilter) };
    case 0xa2: {
      const [inner] = parts(body);
      if (!inner) throw new Error("A not holds one filter.");
      return { not: readFilter(inner) };
    }
    case 0xa3: {
      const [attribute, value] = parts(body);
      if (!attribute || !value) throw new Error("An equality holds a name and a value.");
      return { equal: [attribute.body.toString("utf8"), value.body] };
    }
    case 0x87:
      return { present: body.toString("utf8") };
    default:
      throw new Error(`This directory reads no filter of the kind ${tag.toString(16)}.`);
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const valuesOf = (entry: DirectoryEntry, name: string): [string, Value[]] | undefined =>
  Object.entries(entry.attributes).find(([key]) => same(key, name));

/** An attribute and those that are it with an option (`memberOf;range=0-1499`), as RFC 4512 says to give. */
const given = (entry: DirectoryEntry, name: string): [string, Value[]][] =>
  Object.entries(entry.attributes).filter(
    ([key]) => same(key, name) || key.toLowerCase().startsWith(`${name.toLowerCase()};`),
  );

/** Letter case and blanks at the ends make no other value, as in most of a directory's attributes. */
const equalValues = (stored: Value, sent: Buffer) =>
  Buffer.isBuffer(stored)
    ? stored.equals(sent)
    : stored.trim().toLowerCase() === sent.toString("utf8").trim().toLowerCase();

function matches(entry: DirectoryEntry, filter: SentFilter): boolean {
  if ("and" in filter) return filter.and.every((each) => matches(entry, each));
  if ("or" in filter) return filter.or.some((each) => matches(entry, each));
  if ("not" in filter) return !matches(entry, filter.not);
  if ("present" in filter) return valuesOf(entry, filter.present) !== undefined;
  const [attribute, value] = filter.equal;
  return valuesOf(entry, attribute)?.[1].some((stored) => equalValues(stored, value)) === true;
}

const plainDn = (dn: string) => dn.toLowerCase().replace(/\s*,\s*/g, ",");

const under = (dn: string, base: string) =>
  plainDn(dn) === plainDn(base) || plainDn(dn).endsWith(`,${plainDn(base)}`);

export interface DirectoryOptions {
  entries: DirectoryEntry[];
  /** The account that may search. */
  service?: { dn: string; password: string };
  /** Whether anyone may search without an account. */
  anonymous?: boolean;
  /** `tls`: encrypted from the start. `starttls`: takes a bind only once upgraded. `plain`: neither. */
  security?: "tls" | "starttls" | "plain";
  certificate?: TestCertificate;
  port?: number;
}

export async function startTestDirectory(options: DirectoryOptions): Promise<TestDirectory> {
  const security = options.security ?? "plain";
  const context = options.certificate
    ? createSecureContext({ cert: options.certificate.cert, key: options.certificate.key })
    : undefined;
  if (security !== "plain" && !context) throw new Error("Encryption takes a certificate.");
  const sockets = new Set<Socket>();

  const directory: TestDirectory = {
    port: 0,
    entries: options.entries,
    misbehave: {},
    lockAfter: null,
    failures: new Map(),
    policies: new Map(),
    binds: [],
    searches: [],
    clear: [],
    connections: 0,
    open: () => sockets.size,
    reset() {
      directory.misbehave = {};
      directory.lockAfter = null;
      directory.failures.clear();
      directory.policies.clear();
      directory.binds.length = 0;
      directory.searches.length = 0;
      directory.clear.length = 0;
      directory.connections = 0;
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };

  /** The result code of a bind, counting a wrong password. */
  function bindResult(dn: string, password: string): number {
    if (dn === "" && (password === "" || directory.misbehave.nameless)) return 0;
    if (password === "") return directory.misbehave.emptyPasswords ? 0 : 53;
    const { service } = options;
    if (service && plainDn(dn) === plainDn(service.dn)) {
      return password === service.password ? 0 : 49;
    }
    if (directory.misbehave.bindCode !== undefined) return directory.misbehave.bindCode;
    const entry = directory.entries.find((each) => plainDn(each.dn) === plainDn(dn));
    if (entry?.password === undefined) return 49;
    const failed = directory.failures.get(plainDn(dn)) ?? 0;
    // A locked entry's right password is refused as a wrong one is.
    if (directory.lockAfter !== null && failed >= directory.lockAfter) return 49;
    if (password === entry.password) {
      directory.failures.delete(plainDn(dn));
      return 0;
    }
    directory.failures.set(plainDn(dn), failed + 1);
    return 49;
  }

  function serve(stream: Socket, encrypted: boolean) {
    let held: Buffer = Buffer.alloc(0);
    let as = "";
    /** Entries of a paged search not sent yet, by the cookie that asks for them. */
    const pages = new Map<string, DirectoryEntry[]>();
    let answering = Promise.resolve();

    const send = (bytes: Buffer, half = false) => {
      if (stream.destroyed) return;
      if (half) {
        stream.write(bytes.subarray(0, Math.ceil(bytes.length / 2)), () => stream.destroy());
      } else {
        stream.write(bytes);
      }
    };

    async function bind(id: number, body: Buffer, controls: Buffer | null) {
      const [, name, simple] = parts(body);
      if (!name || !simple) throw new Error("This is no bind.");
      const dn = name.body.toString("utf8");
      const { misbehave } = directory;
      if (simple.tag !== 0x80) {
        send(message(id, result(OP.bound, 7)));
        return;
      }
      const password = simple.body.toString("utf8");
      directory.binds.push({ dn, password, encrypted });
      if (misbehave.silentOn === "bind") return;
      if (security === "starttls" && !encrypted) {
        send(message(id, result(OP.bound, 13)));
        return;
      }
      if (misbehave.referral?.for === "bind" && dn !== options.service?.dn) {
        const uris = encode(0xa3, encode(0x04, misbehave.referral.to));
        send(message(id, result(OP.bound, 10, [uris])));
        return;
      }
      const held = directory.policies.get(plainDn(dn));
      const locked = held?.error === ACCOUNT_LOCKED && held.refuses === true;
      const taken = locked ? 49 : bindResult(dn, password);
      // Else a policy speaks of the right password alone: it says nothing to a wrong one.
      const policy = locked || taken === 0 ? held : undefined;
      const code = policy?.refuses ? 49 : taken;
      const asked = (controls ? parts(controls) : []).some(
        (control) => parts(control.body)[0]?.body.toString() === POLICY,
      );
      as = code === 0 ? dn : "";
      const breaks =
        misbehave.breaksOn === "bind" ||
        (misbehave.breaksOn === "their bind" && dn !== options.service?.dn);
      send(
        message(id, result(OP.bound, code), policy && asked ? policyControl(policy) : undefined),
        breaks,
      );
    }

    function mayRead(): boolean {
      if (options.anonymous) return true;
      const { service } = options;
      return service !== undefined && plainDn(as) === plainDn(service.dn);
    }

    const entryMessage = (id: number, entry: DirectoryEntry, asked: string[]) => {
      const wanted = asked.includes("1.1")
        ? []
        : asked.length === 0
          ? Object.entries(entry.attributes)
          : asked.flatMap((name) => given(entry, name));
      return message(
        id,
        encode(
          OP.entry,
          encode(0x04, directory.misbehave.nameless ? "" : entry.dn),
          encode(
            0x30,
            ...wanted.map(([name, values]) =>
              encode(
                0x30,
                encode(0x04, name),
                encode(0x31, ...values.map((value) => encode(0x04, value))),
              ),
            ),
          ),
        ),
      );
    };

    async function search(id: number, body: Buffer, controls: Buffer | null) {
      const [baseOf, scopeOf, , limitOf, , , filterOf, attributesOf] = parts(body);
      if (!baseOf || !scopeOf || !limitOf || !filterOf || !attributesOf) {
        throw new Error("This is no search.");
      }
      const base = baseOf.body.toString("utf8");
      const scope = (["base", "one", "sub"] as const)[integer(scopeOf)] ?? "sub";
      const filter = readFilter(filterOf);
      const attributes = parts(attributesOf.body).map((each) => each.body.toString("utf8"));
      directory.searches.push({ base, scope, filter, attributes, as, encrypted });
      const { misbehave } = directory;
      if (misbehave.silentOn === "search") return;
      if (misbehave.garbage) {
        send(Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"));
        return;
      }
      if (misbehave.endless) {
        const filler: DirectoryEntry = {
          dn: `cn=filler,${base}`,
          attributes: { [attributes[0] ?? "cn"]: ["x".repeat(16_384)] },
        };
        const bytes = entryMessage(id, filler, attributes);
        const feed = () => {
          if (stream.destroyed) return;
          if (stream.write(bytes)) setImmediate(feed);
          else stream.once("drain", feed);
        };
        feed();
        return;
      }
      if (misbehave.referral?.for === "search") {
        const uris = encode(0xa3, encode(0x04, misbehave.referral.to));
        send(message(id, result(OP.done, 10, [uris])));
        return;
      }
      if (misbehave.searchCode !== undefined) {
        send(message(id, result(OP.done, misbehave.searchCode)));
        return;
      }
      if (!mayRead()) {
        send(message(id, result(OP.done, 50)));
        return;
      }
      if (!directory.entries.some((entry) => under(entry.dn, base))) {
        send(message(id, result(OP.done, 32)));
        return;
      }

      let size = 0;
      let cookie = "";
      for (const control of controls ? parts(controls) : []) {
        const [oid, ...rest] = parts(control.body);
        if (oid?.body.toString() !== PAGED) continue;
        const value = rest.at(-1);
        const [sequence] = value ? parts(value.body) : [];
        const [sizeOf, cookieOf] = sequence ? parts(sequence.body) : [];
        size = sizeOf ? integer(sizeOf) : 0;
        cookie = cookieOf?.body.toString() ?? "";
      }
      const all =
        pages.get(cookie) ??
        directory.entries.filter(
          (entry) =>
            (scope === "base" ? plainDn(entry.dn) === plainDn(base) : under(entry.dn, base)) &&
            matches(entry, filter),
        );
      pages.delete(cookie);
      const limit = integer(limitOf);
      const sent = size > 0 ? all.slice(0, size) : limit > 0 ? all.slice(0, limit) : all;
      const left = size > 0 ? all.slice(size) : [];
      const next = left.length > 0 ? `page-${pages.size + 1}-${id}` : "";
      if (left.length > 0) pages.set(next, left);
      const answers = sent.map((entry) => entryMessage(id, entry, attributes));
      if (misbehave.referral?.for === "beside") {
        answers.push(message(id, encode(OP.reference, encode(0x04, misbehave.referral.to))));
      }
      const page = encode(
        0x30,
        encode(0x04, PAGED),
        encode(0x04, encode(0x30, encodeInteger(0x02, 0), encode(0x04, next))),
      );
      const over = size === 0 && limit > 0 && all.length > limit;
      answers.push(message(id, result(OP.done, over ? 4 : 0), size > 0 ? page : undefined));
      send(Buffer.concat(answers), misbehave.breaksOn === "search");
    }

    async function extended(id: number, body: Buffer) {
      const [name] = parts(body);
      const { misbehave } = directory;
      if (misbehave.silentOn === "starttls") return;
      if (
        name?.body.toString() !== START_TLS ||
        security !== "starttls" ||
        encrypted ||
        misbehave.noStartTls
      ) {
        send(message(id, result(OP.extendedDone, 2)));
        return;
      }
      stream.off("data", read);
      const agreed = message(id, result(OP.extendedDone, 0));
      // A bind's success from someone in between, which must not count once the connection is encrypted.
      const injected = misbehave.injects ? message(id + 1, result(OP.bound, 0)) : Buffer.alloc(0);
      stream.write(Buffer.concat([agreed, injected]));
      const secure = new TLSSocket(stream, { isServer: true, secureContext: context });
      secure.on("error", () => secure.destroy());
      serve(secure, true);
    }

    async function answer({ first }: { first: Element }) {
      const [idOf, operation, controls] = parts(first.body);
      if (!idOf || !operation) throw new Error("This is no message.");
      const id = integer(idOf);
      if (operation.tag === OP.unbind) {
        stream.end();
        return;
      }
      const { delayMs } = directory.misbehave;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (operation.tag === OP.bind) await bind(id, operation.body, controls?.body ?? null);
      else if (operation.tag === OP.search) {
        await search(id, operation.body, controls?.body ?? null);
      } else if (operation.tag === OP.extended) await extended(id, operation.body);
      else throw new Error(`This directory answers no ${operation.tag.toString(16)}.`);
    }

    function read(bytes: Buffer) {
      if (!encrypted) directory.clear.push(Buffer.from(bytes));
      held = Buffer.concat([held, bytes]);
      for (;;) {
        let next: ReturnType<typeof element>;
        try {
          next = element(held);
        } catch {
          // What is no message of the protocol (a TLS greeting, on a port without it) ends the
          // connection, as RFC 4511, 5.3 has a server do.
          stream.destroy();
          return;
        }
        if (!next) return;
        held = next.rest;
        // One after another, as they came.
        answering = answering.then(() => answer(next)).catch(() => void stream.destroy());
      }
    }
    stream.on("data", read);
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    directory.connections++;
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (security !== "tls") {
      serve(socket, false);
      return;
    }
    const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
    secure.on("error", () => secure.destroy());
    serve(secure, true);
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  directory.port = (server.address() as AddressInfo).port;
  return directory;
}
