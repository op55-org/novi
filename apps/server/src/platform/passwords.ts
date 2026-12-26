import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from "node:crypto";
import { isStorable, NoviError } from "@novi/core";

/**
 * Password hashing with scrypt. A hash is stored with its parameters,
 * `scrypt$ln=15,r=8,p=1$<salt>$<hash>` (base64url), so the parameters can
 * be raised later: a hash made with other parameters still verifies, and is
 * replaced at the next successful sign-in.
 *
 * Hashing is deliberately expensive, so at most a few run at once and a
 * bounded number wait; beyond that the server answers `rate-limited`.
 */

export interface ScryptCost {
  /** log2 of N, the CPU and memory cost. */
  ln: number;
  /** Block size. */
  r: number;
  /** Parallelization. */
  p: number;
}

/** The cost new hashes use: about 32 MiB and tens of milliseconds per hash. */
export const DEFAULT_SCRYPT_COST: ScryptCost = { ln: 15, r: 8, p: 1 };

const KEY_LENGTH = 32;
const SALT_LENGTH = 16;

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /**
   * Whether `password` matches `stored`, and whether `stored` should be
   * replaced by a hash with the current parameters. Text no password can
   * be (`isStorable`) matches none, for the work of any other: scrypt
   * would take it for another password. Its HMAC ends a short key with
   * zero bytes, so a password with U+0000 after it has the same hash, and
   * half a character is hashed as U+FFFD.
   */
  verify(password: string, stored: string): Promise<{ ok: boolean; needsRehash: boolean }>;
  /**
   * Does the work of a verification and fails. Used when there is no account
   * to check against, so a failed sign-in takes as long whether or not the
   * email exists.
   */
  burn(password: string): Promise<void>;
}

export interface PasswordHasherOptions {
  cost?: ScryptCost;
  /** Hashes computed at once. */
  concurrency?: number;
  /** Hashes allowed to wait for a turn; more are refused. */
  queueLimit?: number;
}

function derive(password: string, salt: Buffer, cost: ScryptCost): Promise<Buffer> {
  const N = 2 ** cost.ln;
  const options: ScryptOptions = { N, r: cost.r, p: cost.p, maxmem: 256 * N * cost.r };
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, KEY_LENGTH, options, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

function encode(cost: ScryptCost, salt: Buffer, key: Buffer): string {
  return `scrypt$ln=${cost.ln},r=${cost.r},p=${cost.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

function decode(stored: string): { cost: ScryptCost; salt: Buffer; key: Buffer } | null {
  const match = /^scrypt\$ln=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(
    stored,
  );
  if (!match) return null;
  const cost = { ln: Number(match[1]), r: Number(match[2]), p: Number(match[3]) };
  if (cost.ln < 1 || cost.ln > 22 || cost.r < 1 || cost.r > 32 || cost.p < 1 || cost.p > 16) {
    return null;
  }
  return {
    cost,
    salt: Buffer.from(match[4]!, "base64url"),
    key: Buffer.from(match[5]!, "base64url"),
  };
}

/**
 * Runs at most `limit` tasks at once and lets at most `queueLimit` wait. A
 * finishing task hands its slot straight to the next waiting one.
 */
function limiter(limit: number, queueLimit: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running < limit) {
      running++;
    } else {
      if (waiting.length >= queueLimit) {
        throw new NoviError(
          "rate-limited",
          "The server is busy signing people in. Try again in a moment.",
          { details: { retryAfterSeconds: 2 } },
        );
      }
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

export function createPasswordHasher(options: PasswordHasherOptions = {}): PasswordHasher {
  const cost = options.cost ?? DEFAULT_SCRYPT_COST;
  const run = limiter(options.concurrency ?? 4, options.queueLimit ?? 64);
  const dummySalt = randomBytes(SALT_LENGTH);

  return {
    hash: (password) =>
      run(async () => {
        const salt = randomBytes(SALT_LENGTH);
        return encode(cost, salt, await derive(password, salt, cost));
      }),

    verify: (password, stored) =>
      run(async () => {
        const parsed = decode(stored);
        if (!parsed) return { ok: false, needsRehash: false };
        const key = await derive(password, parsed.salt, parsed.cost);
        const same = key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
        const ok = same && isStorable(password);
        const needsRehash =
          parsed.cost.ln !== cost.ln || parsed.cost.r !== cost.r || parsed.cost.p !== cost.p;
        return { ok, needsRehash: ok && needsRehash };
      }),

    burn: (password) =>
      run(async () => {
        await derive(password, dummySalt, cost);
      }),
  };
}
