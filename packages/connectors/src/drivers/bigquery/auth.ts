import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { invalidSetting, unavailable } from "../../errors.ts";
import { TOKEN_AUDIENCE } from "./hosts.ts";
import { countOf, type JsonObject, objectOf, textOf } from "./json.ts";

/**
 * Signing in to Google as a service account, by its key alone (RFC 7523, as
 * Google's "Using OAuth 2.0 for Server to Server Applications" gives it): a
 * token request signed with the account's private key is exchanged for an
 * access token of an hour. The key is read from the connection form and
 * never from a file or the environment, and tokens live in memory only. The
 * address a key gives for tokens (`token_uri`) is not read: Google has one.
 */

/** What a token may do, by the scope Google grants it. */
export const SCOPES = {
  /**
   * Reads metadata and results and runs queries, and nothing that writes: a
   * statement that would is refused by BigQuery itself, whatever the account
   * may do. Every statement runs with it.
   */
  read: "https://www.googleapis.com/auth/bigquery.readonly",
  /** Stops a job, follows it, and plans a statement without running it: the reading scope covers none of them. */
  jobs: "https://www.googleapis.com/auth/bigquery",
} as const;
export type Scope = keyof typeof SCOPES;

/** How long a token is asked for, in seconds: the most Google grants. */
const TOKEN_SECONDS = 3600;
/** A token this near its end is replaced before it is used, in milliseconds. */
const EARLY_MS = 5 * 60_000;

/** The parts of a service account's key Novi reads. */
export interface ServiceAccount {
  email: string;
  privateKey: KeyObject;
  keyId: string | undefined;
  /** The project the account belongs to, where the key says it. */
  project: string | undefined;
  /** What must never be shown: the key's own text, line by line and whole. */
  secrets: readonly string[];
}

const NOT_A_KEY =
  "This is not a service account's key. Paste the whole JSON file Google gave when the key was made.";

/** Reads the key pasted into the form. A refusal never repeats any of it. */
export function readServiceAccount(text: string): ServiceAccount {
  const { type, email, pem, universe, keyId, project } = partsOf(text);
  if (type === "authorized_user" || type === "external_account") {
    throw invalidSetting(
      "These are a person's or a federated sign-in's credentials, not a service account's key. Make a key for a service account, and paste its JSON file.",
    );
  }
  if (type !== "service_account" || email === undefined || pem === undefined) {
    throw invalidSetting(NOT_A_KEY);
  }
  if (universe !== undefined && universe !== "googleapis.com") {
    throw invalidSetting(
      "This key belongs to a Google Cloud of its own domain (a sovereign cloud), which Novi does not reach. Use a key of Google Cloud itself.",
    );
  }
  return {
    email,
    privateKey: readPrivateKey(pem),
    keyId,
    project,
    // A key's last line may be a few characters, which are no secret and might be part of any word.
    secrets: [
      pem,
      ...pem.split(/\r?\n/).filter((line) => line.length >= 16 && !line.startsWith("-----")),
    ],
  };
}

interface KeyParts {
  type: string | undefined;
  email: string | undefined;
  pem: string | undefined;
  universe: string | undefined;
  keyId: string | undefined;
  project: string | undefined;
}

/** The members of a key's file that are read, each text where it is there. */
function partsOf(text: string): KeyParts {
  try {
    const key = objectOf(JSON.parse(text));
    return {
      type: textOf(key.type),
      email: textOf(key.client_email),
      pem: textOf(key.private_key),
      universe: textOf(key.universe_domain),
      keyId: textOf(key.private_key_id),
      project: textOf(key.project_id),
    };
  } catch {
    // Not JSON, or a member that is not text; nothing of it is said.
    throw invalidSetting(NOT_A_KEY);
  }
}

function readPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw invalidSetting(
      "The private key inside this service account's key cannot be read. Paste the JSON file as Google gave it, or make a new key.",
    );
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw invalidSetting(
      "The private key inside this service account's key is not an RSA key, which Google's sign-in takes. Make a new key.",
    );
  }
  return key;
}

/** The signed request for a token of `scope`: a JWT the account asserts of itself. */
function assertion(account: ServiceAccount, scope: Scope, now: number): string {
  const seconds = Math.floor(now / 1000);
  const encode = (part: unknown) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const header = {
    alg: "RS256",
    typ: "JWT",
    ...(account.keyId === undefined ? {} : { kid: account.keyId }),
  };
  const claims = {
    iss: account.email,
    scope: SCOPES[scope],
    aud: TOKEN_AUDIENCE,
    iat: seconds,
    exp: seconds + TOKEN_SECONDS,
  };
  const signed = `${encode(header)}.${encode(claims)}`;
  return `${signed}.${sign("RSA-SHA256", Buffer.from(signed), account.privateKey).toString("base64url")}`;
}

/** The body of a token request, sent as a form. */
export const tokenRequest = (account: ServiceAccount, scope: Scope): string =>
  new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: assertion(account, scope, Date.now()),
  }).toString();

/** What Google answered a token request with. */
export interface TokenAnswer {
  status: number;
  body: JsonObject;
}

interface Token {
  value: string;
  /** When it is replaced, as epoch milliseconds. */
  until: number;
}

/** The access tokens of one connection, one for each scope, each asked for once at a time. */
export class Tokens {
  readonly #ask: (scope: Scope) => Promise<TokenAnswer>;
  readonly #held = new Map<Scope, Promise<Token>>();
  /**
   * Each token given out and when Google stops taking it, as epoch
   * milliseconds, so none that still works is ever shown: one replaced
   * before its end, which a request may still carry, is among them.
   */
  readonly #known = new Map<string, number>();

  /** `ask` sends a token request and resolves with its answer, refusals included. */
  constructor(ask: (scope: Scope) => Promise<TokenAnswer>) {
    this.#ask = ask;
  }

  /** The tokens Google may still take, which must never be shown. */
  get secrets(): string[] {
    const now = Date.now();
    return [...this.#known].flatMap(([value, ends]) => (ends > now ? value : []));
  }

  /** A token of `scope` with some minutes left. */
  async token(scope: Scope): Promise<string> {
    const held = this.#held.get(scope);
    if (held !== undefined) {
      const token = await held;
      if (token.until > Date.now()) return token.value;
      // Another caller may have replaced it while this one waited.
      if (this.#held.get(scope) !== held) return this.token(scope);
    }
    const asked = this.#request(scope);
    this.#held.set(scope, asked);
    // A failure is not kept: the next caller asks again.
    asked.catch(() => {
      if (this.#held.get(scope) === asked) this.#held.delete(scope);
    });
    return (await asked).value;
  }

  /**
   * Forgets a token BigQuery no longer takes, so the next request asks for
   * another. It stays a secret until its end: requests that carried it are
   * still being answered, and one refusal is not proof it opens nothing.
   */
  async refused(scope: Scope, value: string): Promise<void> {
    const held = await this.#held.get(scope)?.catch(() => undefined);
    if (held?.value === value) this.#held.delete(scope);
  }

  async #request(scope: Scope): Promise<Token> {
    const { status, body } = await this.#ask(scope);
    const value = textOf(body.access_token);
    if (status !== 200 || value === undefined) throw refusal(status, body);
    const now = Date.now();
    for (const [old, ends] of this.#known) if (ends <= now) this.#known.delete(old);
    const lasts = (countOf(body.expires_in) ?? TOKEN_SECONDS) * 1000;
    this.#known.set(value, now + lasts);
    return { value, until: now + Math.max(0, lasts - EARLY_MS) };
  }
}

/** A refused token request in words, by the error code OAuth names it with (RFC 6749, 5.2). */
function refusal(status: number, body: JsonObject): Error {
  const code = textOf(body.error);
  const why = textOf(body.error_description) ?? "";
  if (code === "invalid_grant" && /reasonable timeframe|iat|exp/i.test(why)) {
    return unavailable(
      "Google refused to sign the service account in because this server's clock is wrong. Set the clock, and try again.",
    );
  }
  if (code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client") {
    return unavailable(
      "Google refused the service account's key. It may have been deleted or disabled, or the account itself was. Make a new key, and paste its JSON file.",
    );
  }
  return unavailable(
    status >= 500 || status === 429
      ? "Google's sign-in could not answer just now. Try again in a moment."
      : "Google did not sign the service account in. Check the key, and that this server reaches Google's sign-in itself and not a proxy's page.",
  );
}
