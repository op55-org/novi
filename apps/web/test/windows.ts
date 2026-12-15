import { isNoviError, type RunEvent, type ViewWindowAnswer } from "@novi/core";
import type { WindowAsk } from "@novi/viz";
import type { FixtureTarget, WindowsFixture } from "@novi/viz/fixtures";

/**
 * A window route of a fake server, as the server's streams: `started` at
 * once, then what `answer` comes to, a window's `result` followed by its
 * `window` event, or an `error` event in the server's words. The checks
 * the route makes before it reads (who asks, at what revision) are made
 * in `answer`, after `started`, as the server makes them. Closing the
 * connection ends it, as the server's does.
 */
export function windowStream(
  answer: () => Promise<ViewWindowAnswer>,
  signal: AbortSignal | null,
  heartbeats: readonly RunEvent[] = [],
): Response {
  const encoder = new TextEncoder();
  const line = (event: RunEvent) => encoder.encode(`${JSON.stringify(event)}\n`);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(line({ type: "started", runId: "window" }));
      for (const event of heartbeats) controller.enqueue(line(event));
      let events: RunEvent[];
      try {
        events = windowEvents(await answer());
      } catch (error) {
        if (signal?.aborted) {
          controller.error(signal.reason);
          return;
        }
        events = [
          {
            type: "error",
            error: isNoviError(error)
              ? {
                  code: error.code,
                  message: error.message,
                  ...(error.details === undefined ? {} : { details: error.details }),
                }
              : { code: "internal", message: String(error) },
          },
        ];
      }
      for (const event of events) controller.enqueue(line(event));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
}

/** A window's answer as the events a window route streams. */
function windowEvents(answer: ViewWindowAnswer): RunEvent[] {
  const { result, ...end } = answer;
  return [
    { type: "result", result },
    { type: "window", ...end },
  ];
}

/** What a window route's body asks, as the table's source sent it. */
export function windowAsk(body: Record<string, unknown> | undefined): WindowAsk {
  return {
    view: body?.view as WindowAsk["view"],
    window: body?.window as WindowAsk["window"],
    reading: (body?.reading as string | null | undefined) ?? null,
    fresh: body?.fresh === true,
  };
}

/**
 * Reads `ask` of `fixture`, as the server's route does once its checks
 * pass: of every row, or of those `target` keeps, in readings bound to it.
 */
export const readOf = (
  fixture: WindowsFixture,
  ask: WindowAsk,
  signal: AbortSignal | null,
  target?: FixtureTarget,
) =>
  (target === undefined ? fixture.read : fixture.readerFor(target))(
    ask,
    signal ?? new AbortController().signal,
  );
