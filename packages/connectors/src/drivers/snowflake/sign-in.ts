import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";
import { errorField, invalidSetting, messageOf } from "../../errors.ts";

/**
 * Signing in with a key pair ("Authenticating to the server",
 * docs.snowflake.com/en/developer-guide/sql-api/authenticating): each
 * request carries a token signed with the user's private key, which
 * Snowflake checks with the public key an administrator gave the user. The
 * key itself is never sent, and a token is held in memory only.
 */

/** The least bits Snowflake accepts of an RSA key. */
const LEAST_BITS = 2048;
/** How long a token is good for, in seconds; Snowflake takes at most an hour. */
const GOOD_FOR = 300;
/**
 * How long a token is used again, in seconds. Snowflake refuses one it gets
 * more than 60 seconds after it was made (its error 394302), so half of
 * that is left for the request and for clocks that differ.
 */
const USED_FOR = 30;

/**
 * The private key pasted into the form, read once. What is wrong with it is
 * said in words of Novi's own: the library's message is not shown, since it
 * may quote what it read.
 */
export function readPrivateKey(pem: string, passphrase: string | undefined): KeyObject {
  if (/-----BEGIN (RSA )?PUBLIC KEY-----/.test(pem)) {
    throw invalidSetting(
      "This is the public key, which belongs to the user in Snowflake. Paste the private key it was made from (rsa_key.p8).",
    );
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem", ...(passphrase ? { passphrase } : {}) });
  } catch (error) {
    throw invalidSetting(unreadableKey(error, pem, passphrase));
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw invalidSetting(
      "Snowflake's SQL API signs in with an RSA key, and this is a key of another kind. Make an RSA key pair of 2048 bits or more.",
    );
  }
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < LEAST_BITS) {
    throw invalidSetting(
      `This RSA key is shorter than the ${LEAST_BITS} bits Snowflake asks for. Make a longer one.`,
    );
  }
  return key;
}

function unreadableKey(error: unknown, pem: string, passphrase: string | undefined): string {
  const encrypted =
    /-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type: 4,ENCRYPTED/.test(pem) ||
    errorField(error, "code") === "ERR_MISSING_PASSPHRASE" ||
    /passphrase required/i.test(messageOf(error));
  if (!encrypted) {
    return "Novi cannot read this private key. Paste the whole file, with its BEGIN and END lines (rsa_key.p8).";
  }
  return passphrase === undefined
    ? "This private key is encrypted. Enter its passphrase."
    : "The passphrase does not open this private key. Check both.";
}

/** Who signs in, and with what. */
export interface Signer {
  /** The account's identifier as the form gives it. */
  account: string;
  /** The user's login name. */
  user: string;
  key: KeyObject;
}

/**
 * The account as a token names it: in capitals, and without what follows a
 * locator's first period (`xy12345.us-east-2.aws` is a locator and the
 * region it is in; `myorg-myaccount` holds no period).
 */
const accountName = (account: string): string => account.replace(/\..*$/, "").toUpperCase();

const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const HEADER = part({ alg: "RS256", typ: "JWT" });

/** Makes tokens for `signer`, one used again for `USED_FOR` seconds. */
export class Tokens {
  /**
   * What every token of the signer starts with: its header, and who signs.
   * Text that holds this repeats a token, whichever it was and however long
   * ago it was made. By itself it is no secret.
   */
  readonly mark: string;
  readonly #key: KeyObject;
  readonly #subject: string;
  readonly #issuer: string;
  readonly #now: () => number;
  #last: { token: string; madeAt: number } | null = null;

  /** `now` gives the time in milliseconds; the clock unless a test gives another. */
  constructor(signer: Signer, now: () => number = Date.now) {
    this.#key = signer.key;
    this.#now = now;
    this.#subject = `${accountName(signer.account)}.${signer.user.toUpperCase()}`;
    const fingerprint = createHash("sha256")
      .update(createPublicKey(signer.key).export({ type: "spki", format: "der" }))
      .digest("base64");
    this.#issuer = `${this.#subject}.SHA256:${fingerprint}`;
    // The claims' JSON up to the time in it, in the whole groups of three bytes base64 writes alone.
    const constant = Buffer.from(JSON.stringify(this.#who).slice(0, -1));
    const whole = constant.subarray(0, constant.length - (constant.length % 3));
    this.mark = `${HEADER}.${whole.toString("base64url")}`;
  }

  /** The claims that never change, which come first in a token. */
  get #who(): { iss: string; sub: string } {
    return { iss: this.#issuer, sub: this.#subject };
  }

  /** A token for a request sent now. */
  token(): string {
    const now = Math.floor(this.#now() / 1000);
    const last = this.#last;
    // A clock set back would make the last one's time the future's: another is made.
    if (last !== null && now >= last.madeAt && now - last.madeAt < USED_FOR) return last.token;
    const body = `${HEADER}.${part({ ...this.#who, iat: now, exp: now + GOOD_FOR })}`;
    const token = `${body}.${sign("RSA-SHA256", Buffer.from(body), this.#key).toString("base64url")}`;
    this.#last = { token, madeAt: now };
    return token;
  }

  /** `text` with every token of the signer taken out of it, whole. */
  strip(text: string): string {
    const [before = "", ...rest] = text.split(this.mark);
    return before + rest.map((after) => `[hidden]${after.replace(/^[\w.-]+/, "")}`).join("");
  }
}
