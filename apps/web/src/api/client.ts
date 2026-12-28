import {
  DOWNLOAD_ID_HEADER,
  errorBodySchema,
  isNoviError,
  type Json,
  NoviError,
  ResultAssembler,
  type RouteContract,
  type RouteInput,
  type RouteResponse,
  type RunEvent,
  routeUrl,
  runEventSchema,
} from "@novi/core";
import { t } from "../i18n/index.ts";

/**
 * The client of Novi's HTTP API. `call` sends one request described by a
 * route contract from `@novi/core` and returns its typed, validated answer;
 * `runStream` reads the stream of JSON lines a query run answers with.
 *
 * Every failure becomes a `NoviError`: the server's own error, or one that
 * says the server could not be reached or answered something unexpected.
 * Aborting a call's signal rejects with the signal's reason, untouched, so
 * callers (and TanStack Query) can tell a cancellation from a failure.
 *
 * Every request also belongs to the session it was sent in: `endRequests`
 * stops all of them at once, as an abort, and an answer that arrives after
 * that is never handed over.
 */

export interface CallOptions {
  signal?: AbortSignal | undefined;
  /** A binary request part sent as-is, within this session. */
  part?: Blob;
}

/**
 * A run's events as callers receive them. The pieces a large result is sent
 * in (`result-values`) never arrive: its `result` comes whole.
 */
export type RunStreamEvent = Exclude<RunEvent, { type: "result-values" }>;

export interface RunStreamOptions {
  signal?: AbortSignal | undefined;
  /** Receives each event in order: `started`, `heartbeat`s, then `result`, `error`, or `done`. */
  onEvent: (event: RunStreamEvent) => void;
}

export interface ApiClientOptions {
  /** The fetch to use; the browser's by default. Tests pass their own. */
  fetch?: typeof fetch;
  /**
   * Called when a request that needs a session is answered `unauthenticated`
   * (the session ended), before the call rejects. Public routes (sign-in,
   * setup, links) never trigger it: their 401 is an answer, not a lost session.
   */
  onUnauthenticated?: (error: NoviError) => void;
}

/** A call's arguments: the input may be left out when nothing in it is required. */
export type CallArgs<R extends RouteContract> =
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "an object with nothing required" here.
  {} extends RouteInput<R>
    ? [input?: RouteInput<R>, options?: CallOptions]
    : [input: RouteInput<R>, options?: CallOptions];

/** A file a route answered with, read to its end or to where it broke. */
export interface ReadFile {
  /** Its bytes; null where its answer broke before its end: nobody may take a part for the file. */
  blob: Blob | null;
  /** The name the server gives it, if any. */
  name: string | null;
  /** The download's id, to ask how it ended, if the server gives one. */
  download: string | null;
  /** Aborted when the session it was asked for in ends: what is asked of it later belongs there too. */
  signal: AbortSignal;
}

export interface ApiClient {
  call<R extends RouteContract>(contract: R, ...args: CallArgs<R>): Promise<RouteResponse<R>>;
  runStream(url: string, body: unknown, options: RunStreamOptions): Promise<void>;
  /**
   * Asks a route that answers with a file (`stream: "file"`) and reads it
   * to its end. `accept` is the type of file asked for. Rejects where no
   * file began; one that broke before its end resolves without its bytes.
   */
  file(url: string, body: unknown, accept: string, options?: CallOptions): Promise<ReadFile>;
  /**
   * Stops every request on its way, which rejects as aborted with `reason`;
   * requests sent afterwards are not affected. For when the session they
   * were sent in ends: their answers belong to no one on the page.
   */
  endRequests(reason?: unknown): void;
}

/** The reason requests are stopped with when their session ends. */
export function sessionEnded(): DOMException {
  return new DOMException("The session these requests belong to ended.", "AbortError");
}

/** Why a request did not reach the server, in `NoviError.details.reason`. */
export const UNREACHABLE = "unreachable";

/** Whether an error says that Novi's server could not be reached at all. */
export function isUnreachable(error: unknown): boolean {
  return error instanceof NoviError && error.details?.reason === UNREACHABLE;
}

/** Whether an error is the server's refusal because the person may not do this. */
export function isForbidden(error: unknown): boolean {
  return isNoviError(error) && error.code === "forbidden";
}

/** Whether an error says the thing asked for does not exist. */
export function isNotFound(error: unknown): boolean {
  return isNoviError(error) && error.code === "not-found";
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

function unreachable(cause: unknown): NoviError {
  return new NoviError(
    "unavailable",
    t("Novi's server could not be reached. Check your connection, then try again."),
    { details: { reason: UNREACHABLE }, cause },
  );
}

function unexpected(detail: string): NoviError {
  return new NoviError(
    "internal",
    t(
      "Novi's server sent an answer this page does not understand. Reload the page; if this keeps happening, the page and the server may be different versions.",
    ),
    { details: { detail } },
  );
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Turns a failed response into the error it carries, or one that says what came back. */
async function errorFrom(response: Response): Promise<NoviError> {
  const text = await response.text().catch(() => "");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const body = errorBodySchema.safeParse(json);
  if (body.success) {
    const { code, message, details } = body.data.error;
    return new NoviError(code, message, details === undefined ? undefined : { details });
  }
  // Not an answer from Novi: a proxy in between could not reach the server.
  if (response.status >= 500) {
    return new NoviError(
      "unavailable",
      t("Novi's server is not reachable. It may be starting or stopped; try again in a moment."),
      { details: { reason: UNREACHABLE, status: response.status } },
    );
  }
  return unexpected(`HTTP ${response.status}`);
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  // Aborted, and replaced, when the session ends; every request listens to it.
  let session = new AbortController();

  /** The signal a request listens to: its caller's, and its session's. */
  function requestSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, session.signal]) : session.signal;
  }

  async function send(
    url: string,
    method: string,
    body: unknown,
    accept: string,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: accept };
    // The server refuses a state-changing request without this header, which
    // a page on another site cannot add without a preflight Novi never allows.
    if (!SAFE_METHODS.has(method)) headers["X-Novi-Request"] = "1";
    const init: RequestInit = { method, headers, credentials: "same-origin" };
    if (body instanceof Blob) {
      headers["Content-Type"] = "application/octet-stream";
      init.body = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (signal) init.signal = signal;
    try {
      return await doFetch(url, init);
    } catch (error) {
      if (aborted(signal)) throw signal?.reason ?? error;
      throw unreachable(error);
    }
  }

  async function fail(
    response: Response,
    needsSession: boolean,
    signal: AbortSignal,
  ): Promise<never> {
    const error = await errorFrom(response);
    if (aborted(signal)) throw signal.reason;
    if (error.code === "unauthenticated" && needsSession) options.onUnauthenticated?.(error);
    throw error;
  }

  return {
    async call<R extends RouteContract>(
      contract: R,
      ...args: CallArgs<R>
    ): Promise<RouteResponse<R>> {
      const [input, callOptions] = args;
      const signal = requestSignal(callOptions?.signal);
      const url = routeUrl(
        contract.path,
        input?.params as Record<string, string | number> | undefined,
        input?.query as Record<string, unknown> | undefined,
      );
      const response = await send(
        url,
        contract.method,
        callOptions?.part ?? input?.body,
        "application/json",
        signal,
      );
      if (!response.ok) return fail(response, contract.access !== "public", signal);

      let json: unknown;
      try {
        json = await response.json();
      } catch (error) {
        if (aborted(signal)) throw signal?.reason ?? error;
        throw unexpected("The body is not JSON.");
      }
      // The session ended while the answer was read: it is no one's to see.
      if (aborted(signal)) throw signal.reason;
      const parsed = contract.response.safeParse(json);
      if (!parsed.success) {
        throw unexpected(
          parsed.error.issues
            .slice(0, 3)
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        );
      }
      return parsed.data as RouteResponse<R>;
    },

    async runStream(url, body, { signal: callerSignal, onEvent }) {
      const signal = requestSignal(callerSignal);
      const response = await send(url, "POST", body, "application/x-ndjson", signal);
      if (!response.ok) return fail(response, true, signal);
      if (!response.body) throw unexpected("The answer has no body.");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      // Closing the body closes the connection, which cancels the run on the server.
      const close = () => {
        reader.cancel(signal?.reason).catch(() => {});
      };
      signal?.addEventListener("abort", close, { once: true });

      let buffer = "";
      let finished = false;
      let ended = false;
      // A large result arrives as slices of its columns and then a result without data.
      const results = new ResultAssembler();
      const handle = (line: string) => {
        // Blank lines are tolerated as keep-alives, like heartbeats.
        if (line.trim() === "") return;
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          throw unexpected("A line of the run's answer is not JSON.");
        }
        const event = runEventSchema.safeParse(json);
        if (!event.success) throw unexpected("A line of the run's answer is not a run event.");
        // One run ends with its result or error; several (keyed by card) end with `done`.
        const data = event.data;
        const whole = results.add(data);
        if (data.type === "result-values") return;
        if (data.type === "done") finished = true;
        else if ((data.type === "result" || data.type === "error") && data.key === undefined) {
          finished = true;
        }
        if (aborted(signal)) throw signal.reason;
        onEvent(data.type === "result" && whole !== null ? { ...data, result: whole } : data);
      };

      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            if (aborted(signal)) throw signal?.reason ?? error;
            throw unreachable(error);
          }
          if (aborted(signal)) throw signal?.reason;
          if (chunk.done) break;
          // A chunk may end inside a line, or inside a character: keep the unfinished end.
          buffer += decoder.decode(chunk.value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            handle(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
        }
        ended = true;
        // A last line without its end is whole, or was cut in its middle: the stream broke there.
        const last = buffer + decoder.decode();
        if (isJson(last)) handle(last);
        else if (last.trim() !== "") finished = false;
      } finally {
        signal?.removeEventListener("abort", close);
        // Leaving early (aborted, or a line that is not an event): close the connection now.
        if (!ended) await reader.cancel(signal?.reason).catch(() => {});
      }
      if (!finished) {
        if (aborted(signal)) throw signal.reason;
        throw new NoviError(
          "unavailable",
          t("The connection to Novi's server closed before the answer arrived. Try again."),
          { details: { reason: UNREACHABLE } satisfies Record<string, Json> },
        );
      }
    },

    async file(url, body, accept, callOptions) {
      const signal = requestSignal(callOptions?.signal);
      const response = await send(url, "POST", body, accept, signal);
      if (!response.ok) return fail(response, true, signal);
      // The server was reached, and began the file: why it broke is the server's to say.
      const blob = await response.blob().catch(() => null);
      // The session ended while the file was read: it is no one's to keep.
      if (aborted(signal)) throw signal.reason;
      return {
        blob,
        name: fileName(response.headers.get("Content-Disposition")),
        download: response.headers.get(DOWNLOAD_ID_HEADER),
        signal,
      };
    },

    endRequests(reason = sessionEnded()) {
      const ending = session;
      session = new AbortController();
      ending.abort(reason);
    },
  };
}

/** Whether a text is a whole JSON document. */
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The file name a `Content-Disposition` header gives, if any. */
function fileName(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      // Fall through to the plain name.
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? null;
}
