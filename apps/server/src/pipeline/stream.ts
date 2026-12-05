import { NoviError, type RunEvent, runEventSchema } from "@novi/core";
import type { Logger } from "../platform/logger.ts";

/**
 * Runs answer with a stream of `RunEvent`s as JSON lines
 * (`application/x-ndjson`), written as each is ready, with a heartbeat at
 * a fixed interval so proxies keep the connection while a data source
 * works. The client closing the connection (cancelling the body, or the
 * request's own signal) aborts the signal the work runs under, which
 * cancels its statements.
 */

export interface StreamOptions {
  /** The request's signal: aborted when the client goes away. */
  requestSignal: AbortSignal;
  /** Milliseconds between heartbeats. */
  heartbeatMs: number;
  /** Check each event against its schema before writing it (tests). */
  validate: boolean;
  /** Where errors that are not Novi's are written. */
  logger: Logger;
}

/** Writes events of the stream; a no-op once the client has gone. */
export type Emit = (event: RunEvent) => void;

/**
 * A streaming response whose events `work` emits. Whatever `work` throws
 * becomes an `error` event; the stream then ends.
 */
export function eventStream(
  options: StreamOptions,
  work: (emit: Emit, signal: AbortSignal) => Promise<void>,
): Response {
  const abort = new AbortController();
  const encoder = new TextEncoder();
  let open = true;
  let heartbeat: NodeJS.Timeout | undefined;
  const onRequestAbort = () => abort.abort();

  const stop = () => {
    open = false;
    clearInterval(heartbeat);
    options.requestSignal.removeEventListener("abort", onRequestAbort);
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit: Emit = (event) => {
        if (!open) return;
        if (options.validate) runEventSchema.parse(event);
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The stream was closed under us: the client went away.
          open = false;
          abort.abort();
        }
      };
      if (options.requestSignal.aborted) abort.abort();
      else options.requestSignal.addEventListener("abort", onRequestAbort, { once: true });
      heartbeat = setInterval(() => emit({ type: "heartbeat" }), options.heartbeatMs);
      heartbeat.unref?.();
      void (async () => {
        try {
          await work(emit, abort.signal);
        } catch (error) {
          if (!(error instanceof NoviError)) {
            options.logger.error("A run's stream failed unexpectedly.", { error });
          }
          emit(errorEvent(error));
        } finally {
          const wasOpen = open;
          stop();
          if (wasOpen) {
            try {
              controller.close();
            } catch {
              // Already closed by the client.
            }
          }
        }
      })();
    },
    cancel() {
      stop();
      abort.abort();
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** An `error` event for anything thrown; only `NoviError`s keep their words. */
export function errorEvent(error: unknown, key?: string): RunEvent {
  const failure =
    error instanceof NoviError
      ? error
      : new NoviError("internal", "Something went wrong on the server while running this.");
  const body: Extract<RunEvent, { type: "error" }>["error"] = {
    code: failure.code,
    message: failure.message,
  };
  if (failure.details !== undefined) body.details = failure.details;
  return key === undefined ? { type: "error", error: body } : { type: "error", key, error: body };
}
