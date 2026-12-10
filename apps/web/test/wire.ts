import { vi } from "vitest";

/**
 * The network between the app and a fake server: it records each request,
 * lets a test hold answers so they come late and out of order, and fail
 * the next request to a route. The server acts on each request when it
 * arrives, as a real one does; only its answer waits. A request whose
 * signal aborts while its answer waits rejects, as fetch does, and one
 * sent with an aborted signal never reaches the server.
 */

/** What a fake answers: a status and a JSON body. */
export interface Answer {
  status: number;
  body: unknown;
}

export const ok = (body: unknown): Answer => ({ status: 200, body });

export const refuse = (
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Answer => ({
  status,
  body: { error: { code, message, ...(details === undefined ? {} : { details }) } },
});

/** The words of a refusal a fake would answer with. */
export function messageOf(answer: Answer): string {
  const body = answer.body as { error?: { message?: unknown } } | null;
  const message = body?.error?.message;
  if (typeof message !== "string") throw new Error("Not a refusal.");
  return message;
}

/** One request the app sent. */
export interface Call {
  method: string;
  path: string;
  /** The address's query; fakes that keep their own calls may leave it out. */
  query?: URLSearchParams;
  body: Record<string, unknown> | undefined;
}

/** Answers held on one route, for a test to send when it chooses. */
export interface Held {
  /** How many answers are waiting. */
  count: () => number;
  /** Sends the waiting answer at `index`, the oldest by default. */
  release: (index?: number) => void;
  /** Sends every waiting answer and holds no more. */
  end: () => void;
}

interface Hold {
  method: string;
  path: RegExp;
  waiting: (() => void)[];
}

export class Wire {
  calls: Call[] = [];
  private holds: Hold[] = [];
  private interrupts: { method: string; path: RegExp; answer: () => Answer }[] = [];
  private failures: { method: string; path: RegExp; answer: () => Answer }[] = [];
  private readonly serve: (call: Call) => Answer;

  constructor(serve: (call: Call) => Answer) {
    this.serve = serve;
  }

  /** Holds every answer to a route until the test sends it. */
  hold(method: string, path: RegExp): Held {
    const hold: Hold = { method, path, waiting: [] };
    this.holds.push(hold);
    return {
      count: () => hold.waiting.length,
      release: (index = 0) => hold.waiting.splice(index, 1)[0]?.(),
      end: () => {
        this.holds = this.holds.filter((each) => each !== hold);
        for (const send of hold.waiting.splice(0)) send();
      },
    };
  }

  /** Answers the next request to a route with `answer`, without the server acting on it. */
  interrupt(method: string, path: RegExp, answer: () => Answer): void {
    this.interrupts.push({ method, path, answer });
  }

  /** Answers every request to a route with `answer` until the returned function is called. */
  failWhile(method: string, path: RegExp, answer: () => Answer): () => void {
    const failing = { method, path, answer };
    this.failures.push(failing);
    return () => {
      this.failures = this.failures.filter((each) => each !== failing);
    };
  }

  /** The calls to one route, by method and path pattern. */
  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((call) => call.method === method && path.test(call.path));
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw signal.reason;
    const url = new URL(String(input), "http://novi.test");
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const call: Call = { method, path: url.pathname, query: url.searchParams, body };
    this.calls.push(call);
    const interrupt = this.interrupts.findIndex(
      (each) => each.method === method && each.path.test(url.pathname),
    );
    const failing = this.failures.find(
      (each) => each.method === method && each.path.test(url.pathname),
    );
    const answer =
      interrupt >= 0
        ? (this.interrupts.splice(interrupt, 1)[0]?.answer() ?? ok({}))
        : failing
          ? failing.answer()
          : this.serve(call);
    const hold = this.holds.find((each) => each.method === method && each.path.test(url.pathname));
    if (hold) {
      await new Promise<void>((resolve, reject) => {
        const send = () => resolve();
        hold.waiting.push(send);
        signal?.addEventListener(
          "abort",
          () => {
            hold.waiting = hold.waiting.filter((each) => each !== send);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  });
}

/**
 * One part of a list as the server gives it: from the cursor the query
 * names, at most its `limit` (1 to 100; the server's 50 otherwise), and
 * where the next part starts. The fake's cursor is an offset in `all`,
 * named by the list's `order` when it comes in more than one, as the
 * server's is; one it could not have given (another order's, a limit the
 * server refuses) is null, for the fake to refuse as the server does.
 *
 * With `emptyFirst`, the first part holds nothing and more is to come, as
 * when the server judged a batch the person may see none of.
 */
export function partOf<T>(
  all: readonly T[],
  query: URLSearchParams | undefined,
  order?: string,
  options: { emptyFirst?: boolean } = {},
): { items: T[]; nextCursor: string | null } | null {
  const cursor = query?.get("cursor") ?? null;
  const limit = Number(query?.get("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  const prefix = order === undefined ? "at-" : `${order}@at-`;
  if (cursor === null && options.emptyFirst) return { items: [], nextCursor: `${prefix}0` };
  const offset = cursor?.startsWith(prefix) ? cursor.slice(prefix.length) : null;
  if (cursor !== null && (offset === null || !/^\d+$/.test(offset))) return null;
  const start = offset === null ? 0 : Number(offset);
  if (start > all.length) return null;
  const end = start + limit;
  return {
    items: all.slice(start, end),
    nextCursor: end < all.length ? `${prefix}${end}` : null,
  };
}
