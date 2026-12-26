import { channel } from "node:diagnostics_channel";
import { quotable } from "@novi/core/engine";

/** UTF-8 bytes kept of one engine message, including any notice of a cut. */
export const MESSAGE_BYTES = 16 * 1024;

/**
 * The fewest characters of a secret `redact` hides: fewer are left as they
 * are, since they would take ordinary words apart. A form that asks for a
 * secret a service may repeat declares this as its `minLength`.
 */
export const HIDDEN_FROM = 4;

type Secrets = readonly (string | null | undefined)[];

/** Counts only, never the text, including when nobody may see the error. */
const intake = channel("novi.engine.message");

/**
 * Replace matches of a literal in one pass. The prefix table gives the
 * longest possible match still in progress at a cut, even for a password
 * made of repetitions of the same few letters.
 */
function hide(text: string, secret: string, cut: boolean): string {
  const size = Math.min(secret.length, text.length);
  const prefix = new Uint32Array(size);
  let same = 0;
  for (let i = 1; i < size; i++) {
    while (same && secret[same] !== secret[i]) same = prefix[same - 1] ?? 0;
    if (secret[same] === secret[i]) same++;
    prefix[i] = same;
  }
  let result = "";
  let from = 0;
  same = 0;
  for (let i = 0; i < text.length; i++) {
    while (same && secret[same] !== text[i]) same = prefix[same - 1] ?? 0;
    if (secret[same] === text[i]) same++;
    if (same === secret.length) {
      result += `${text.slice(from, i + 1 - same)}[hidden]`;
      from = i + 1;
      same = 0;
    }
  }
  if (cut && same > 0) return `${result + text.slice(from, -same)}[hidden]`;
  return result + text.slice(from);
}

/**
 * Begin at the separator. Scheme scans cannot cross another separator,
 * user names stop at the first colon or slash, and after a password we
 * resume at its end, even when there is no @. No suffix is tried twice.
 */
function hidePasswords(text: string, cut: boolean): string {
  let result = "";
  let from = 0;
  for (let at = text.indexOf("://"); at >= 0; at = text.indexOf("://", at + 3)) {
    let scheme = at;
    while (scheme > from && /[a-z0-9+.-]/i.test(text.charAt(scheme - 1))) scheme--;
    while (
      scheme < at &&
      (!/[a-z]/i.test(text.charAt(scheme)) || /\w/.test(text.charAt(scheme - 1)))
    )
      scheme++;
    if (scheme === at) continue;
    let colon = at + 3;
    while (colon < text.length && !/[:/@\s]/.test(text.charAt(colon))) colon++;
    if (colon === at + 3 || text[colon] !== ":") continue;
    let end = colon + 1;
    while (end < text.length && !/[@\s]/.test(text.charAt(end))) end++;
    if (end > colon + 1 && (text[end] === "@" || (cut && end === text.length))) {
      result += `${text.slice(from, colon + 1)}[hidden]`;
      from = end;
    }
    at = end - 3;
  }
  return result + text.slice(from);
}

/** Hide credentials and known secrets. Short literals would replace ordinary words. */
export function redact(text: string, secrets: Secrets, cut = false): string {
  let result = hidePasswords(text, cut);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= HIDDEN_FROM)
      result = hide(result, secret, cut);
  }
  return result;
}

/** Copies a complete UTF-8 prefix, without keeping the original string alive. */
function head(text: string, bytes: number): string {
  const buffer = Buffer.allocUnsafe(bytes);
  return buffer.toString("utf8", 0, buffer.write(text));
}

/**
 * The only text from an engine that may enter an error. Cut before
 * scanning, then allow for replacements that grew and for the length.
 * It can be kept as well as shown (`quotable`).
 * `bytes` counts the full message where the reader already dropped a tail.
 */
export function engineText(
  text: string,
  secrets: Secrets = [],
  bytes = Buffer.byteLength(text),
): string {
  const cut = bytes > MESSAGE_BYTES;
  const shown = quotable(redact(cut ? head(text, MESSAGE_BYTES) : text, secrets, cut));
  if (!cut && Buffer.byteLength(shown) <= MESSAGE_BYTES) return shown;
  const suffix = `… (message cut, ${bytes} bytes in full)`;
  return head(shown, MESSAGE_BYTES - Buffer.byteLength(suffix)) + suffix;
}

/**
 * An engine's answer in pieces. Only the head is copied, so even a tiny
 * slice of a large network buffer cannot hold the rest of it alive.
 */
export class MessageHead {
  readonly #head = Buffer.allocUnsafe(MESSAGE_BYTES);
  #bytes = 0;

  get bytes(): number {
    return this.#bytes;
  }

  add(piece: Buffer): void {
    if (this.#bytes < MESSAGE_BYTES) piece.copy(this.#head, this.#bytes);
    this.#bytes += piece.length;
  }

  /** Decode only whole characters at a cut. */
  text(): string {
    const kept = Math.min(this.#bytes, MESSAGE_BYTES);
    if (intake.hasSubscribers) intake.publish({ bytes: this.#bytes, kept });
    return new TextDecoder().decode(this.#head.subarray(0, kept), { stream: kept < this.#bytes });
  }
}

/** Drain an HTTP failure while retaining only its prefix. */
export async function readMessage(stream: AsyncIterable<Buffer>): Promise<MessageHead> {
  const message = new MessageHead();
  for await (const piece of stream) message.add(piece);
  return message;
}
