import { NoviError, UPLOAD_PART_BYTES } from "@novi/core";
import type { Context } from "hono";
import type { AppEnv } from "./router.ts";

/** Largest ordinary API request, allowing for a dashboard with many cards. */
export const BODY_LIMIT_BYTES = UPLOAD_PART_BYTES;

/** Request limits use binary units. Give callers the exact byte count for their client or proxy. */
export function requestSize(bytes: number): string {
  if (bytes % 1024 !== 0) return bytes === 1 ? "1 byte" : `${bytes.toLocaleString("en-US")} bytes`;
  const kib = bytes / 1024;
  const size = kib % 1024 === 0 ? `${kib / 1024} MiB` : `${kib} KiB`;
  return `${size} (${bytes.toLocaleString("en-US")} bytes)`;
}

/** The API answers this as invalid input. The agents' protocol calls for 413. */
export class BodyTooLarge extends NoviError {
  constructor(limit: number) {
    super(
      "invalid-request",
      `The request is too large. Remove some content to fit within ${requestSize(limit)}, then try again.`,
    );
  }
}

/** What a request is told whose text is not UTF-8, which JSON and addresses are written in. */
export const NOT_UTF8 = "The request holds text that is not UTF-8. Send it as UTF-8.";

/** A body whose bytes are not text. The agents' protocol calls it a parse error. */
export class BodyNotText extends NoviError {
  constructor() {
    super("invalid-request", NOT_UTF8);
  }
}

/** Header only. Even getting the Node adapter's Request.body can start pulling bytes. */
export function declaredLength(request: Request): number | null {
  if (request.method === "GET" || request.method === "HEAD") return 0;
  if (request.headers.has("transfer-encoding")) return null;
  const length = request.headers.get("content-length");
  return length === null ? null : Number(length);
}

/** Refuse a declared oversize body even if the sender never sends a byte. */
export function checkBodyLength(request: Request, limit: number): void {
  if ((declaredLength(request) ?? 0) > limit) throw new BodyTooLarge(limit);
}

/**
 * Count before handing on each chunk, even for a declared length. A file
 * part supplies its own refusal for a failed read or a wrong size. A
 * failed write propagates as such. Nothing is queued here between writes.
 */
export async function readBody(
  request: Pick<Request, "body">,
  limit: number,
  consume?: (chunk: Uint8Array, offset: number) => void | Promise<void>,
  invalidPart?: () => NoviError,
): Promise<number> {
  const reader = request.body?.getReader();
  if (!reader) return 0;
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        throw invalidPart?.() ?? error;
      });
      if (done) return bytes;
      if (bytes + value.byteLength > limit) throw invalidPart?.() ?? new BodyTooLarge(limit);
      await consume?.(value, bytes);
      bytes += value.byteLength;
    }
  } finally {
    // Destroying the incoming socket here could lose the refusal itself.
    reader.releaseLock();
  }
}

/** Even an action with no input must refuse an oversized body before acting. */
export async function checkUnusedBody(c: Context<AppEnv>, limit: number): Promise<void> {
  try {
    await readBody(c.req.raw, limit);
  } catch (error) {
    if (!(error instanceof BodyTooLarge) && requestGone(c.env))
      throw new NoviError("invalid-request", BODY_CUT_SHORT);
    throw error;
  }
}

/**
 * Decode as bytes arrive so the request has no growing byte buffer beside
 * its text. Bytes that are not UTF-8 are refused (`BodyNotText`), not read
 * as U+FFFD in their place. A request cut short by HTTP_TIMING or a
 * disconnect is refused without logging a server fault.
 */
export async function bodyText(c: Context<AppEnv>, limit: number): Promise<string | null> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = (chunk?: Uint8Array) => {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new BodyNotText();
    }
  };
  let text = "";
  try {
    await readBody(c.req.raw, limit, (chunk) => {
      text += decode(chunk);
    });
    return text + decode();
  } catch (error) {
    if (error instanceof BodyTooLarge || error instanceof BodyNotText) throw error;
    if (requestGone(c.env)) return null;
    throw error;
  }
}

/** Keep a small form byte-exact for both multipart and URL-encoded fields. */
export async function bodyForm(c: Context<AppEnv>, limit: number): Promise<FormData | null> {
  const bytes = new Uint8Array(limit);
  try {
    const size = await readBody(c.req.raw, limit, (chunk, offset) => bytes.set(chunk, offset));
    return await new Response(bytes.subarray(0, size), {
      headers: { "content-type": c.req.header("content-type") ?? "" },
    }).formData();
  } catch (error) {
    if (error instanceof BodyTooLarge) throw error;
    return null;
  }
}

/** Whether the Node adapter's request (`env.incoming`) was ended before its body was read. */
function requestGone(env: unknown): boolean {
  if (typeof env !== "object" || env === null || !("incoming" in env)) return false;
  const incoming = env.incoming;
  if (typeof incoming !== "object" || incoming === null) return false;
  return (
    ("destroyed" in incoming && incoming.destroyed === true) ||
    ("aborted" in incoming && incoming.aborted === true)
  );
}

/** What a request that ended before its body arrived is told, though no one reads it. */
export const BODY_CUT_SHORT = "The request ended before its body arrived.";
