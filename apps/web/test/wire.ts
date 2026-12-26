import type { RouteContract } from "@novi/core";
import * as core from "@novi/core";
import { act, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";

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

// Static paths (such as /users/me) take precedence over /users/:id.
const checked = Object.entries(core)
  .flatMap(([name, group]) =>
    name.endsWith("Routes") && group && typeof group === "object"
      ? (Object.values(group) as RouteContract[])
      : [],
  )
  .sort((a, b) => Number(a.path.includes(":")) - Number(b.path.includes(":")))
  .map((route) => ({
    route,
    path: new RegExp(`^${route.path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`),
  }));

/**
 * Parse before a gate, interruption or stream can consume the request, as
 * the server's router does: an address that is not text, and text its
 * database cannot hold, are refused first, whatever the contract says. What
 * is refused is told in the server's words, each field at the server's path
 * (`details.issues`).
 */
export function readRequest(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input), "http://novi.test");
  const method = init?.method ?? "GET";
  const refused = (error: core.NoviError) =>
    Response.json(error.toBody(), { status: error.status });
  for (const { route, path } of checked) {
    if (route.method !== method) continue;
    const match = path.exec(url.pathname);
    if (!match) continue;
    let body: unknown;
    try {
      if (typeof init?.body === "string") body = JSON.parse(init.body);
    } catch {
      return refused(new core.NoviError("invalid-request", "The body is not valid JSON."));
    }
    const notText = core.addressProblem(url.pathname, route.query ? url.search : "", route.path);
    if (notText !== null) return refused(core.invalidRequest({ issues: [notText] }));
    const segments = Object.fromEntries(
      Object.entries(match.groups ?? {}).map(([name, text]) => [name, core.decodeAddress(text)]),
    );
    const params = route.params?.safeParse(segments);
    const values = Object.fromEntries(
      [...url.searchParams.keys()].map((name) => {
        const all = url.searchParams.getAll(name);
        return [name, all.length === 1 ? all[0] : all];
      }),
    );
    const sent = [
      ["params", route.params, segments],
      ["query", route.query, values],
      ["body", route.body, body],
    ] as const;
    for (const [part, schema, value] of sent) {
      const problems = schema ? core.textProblems(value, schema) : [];
      if (problems.length > 0) return refused(core.invalidRequest({ issues: problems }, part));
    }
    const query = route.query?.safeParse(values);
    const parsed = route.body?.safeParse(body);
    if (params?.success === false) return refused(core.invalidRequest(params.error, "params"));
    if (query?.success === false) return refused(core.invalidRequest(query.error, "query"));
    if (parsed?.success === false) return refused(core.invalidRequest(parsed.error, "body"));
    if (query?.data && typeof query.data === "object") {
      for (const [name, value] of Object.entries(query.data))
        if (typeof value === "string") url.searchParams.set(name, value);
    }
    return { url, method, body: parsed?.data as Record<string, unknown> | undefined };
  }
  return Response.json(refuse(404, "not-found", "There is no such route.").body, { status: 404 });
}

/** Answers held on one route, for a test to send when it chooses. */
export interface Held {
  /** How many answers are waiting. */
  count: () => number;
  /** Sends the waiting answer at `index`, the oldest by default. */
  release: (index?: number) => void;
  /** Sends every waiting answer and holds no more. */
  end: () => void;
  /** Waits until the page has read every answer sent, and has done what it does with it. */
  landed: () => Promise<void>;
}

interface Hold {
  method: string;
  path: RegExp;
  waiting: (() => void)[];
  /** One for each answer sent: settled once the page has read it. */
  read: Promise<unknown>[];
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
    const hold: Hold = { method, path, waiting: [], read: [] };
    this.holds.push(hold);
    return {
      count: () => hold.waiting.length,
      release: (index = 0) => hold.waiting.splice(index, 1)[0]?.(),
      end: () => {
        this.holds = this.holds.filter((each) => each !== hold);
        for (const send of hold.waiting.splice(0)) send();
      },
      landed: async () => {
        await waitFor(() => expect(hold.read).not.toHaveLength(0));
        await act(async () => {
          await Promise.all(hold.read);
          // What follows a read (the client's checks, the query's state) is done by the next turn.
          await new Promise((done) => setTimeout(done));
        });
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
    const request = readRequest(input, init);
    if (request instanceof Response) return request;
    const { url, method, body } = request;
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
    const response = new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
    if (hold) {
      const json = response.json.bind(response);
      hold.read.push(
        new Promise((read) => {
          response.json = () => json().finally(() => read(undefined));
        }),
      );
    }
    return response;
  });
}

/** Sizes to serve in turn, including empty parts. A cursor still advances over an empty part. */
export interface PartOptions {
  emptyFirst?: boolean;
  sizes?: readonly number[];
}

/** Binds a cursor to the route, source and search it came from. */
export function listScope(path: string, query: URLSearchParams | undefined): string {
  return Buffer.from(
    JSON.stringify([
      path,
      query?.get("q")?.trim(),
      query?.get("buildable"),
      query?.get("type"),
      query?.get("schema"),
      query?.get("name"),
      query?.get("ignoreCase"),
    ]),
  ).toString("base64url");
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
  options: PartOptions = {},
): { items: T[]; nextCursor: string | null } | null {
  const cursor = query?.get("cursor") ?? null;
  const limit = Number(query?.get("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  const prefix = order === undefined ? "at-" : `${order}@at-`;
  if (cursor === null && options.emptyFirst) return { items: [], nextCursor: `${prefix}0` };
  const sizes = options.sizes ?? [];
  const suffix = cursor?.startsWith(prefix) ? cursor.slice(prefix.length) : "";
  const match = /^(\d+)(?:\.(\d+))?$/.exec(suffix);
  if (cursor !== null && !match) return null;
  const start = Number(match?.[1] ?? 0);
  const page = Number(match?.[2] ?? 0);
  if (start > all.length || page > sizes.length) return null;
  const end = start + Math.min(limit, sizes[page] ?? limit);
  return {
    items: all.slice(start, end),
    nextCursor:
      end < all.length ? `${prefix}${end}${page < sizes.length ? `.${page + 1}` : ""}` : null,
  };
}
