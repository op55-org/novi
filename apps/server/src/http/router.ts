import {
  type BaseMap,
  type Json,
  NoviError,
  type RouteContract,
  type RouteRequest,
  type RouteResponse,
  textProblems,
  uploadRoutes,
} from "@novi/core";
import type { Context, Hono } from "hono";
import { except } from "hono/combine";
import { getCookie } from "hono/cookie";
import { matchedRoutes } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { resolveSession, type SessionInfo, sessionCookieName } from "../identity/sessions.ts";
import { isAdministrator, loadUserSubject, type UserSubject } from "../identity/subject.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";
import {
  BODY_CUT_SHORT,
  BODY_LIMIT_BYTES,
  BodyTooLarge,
  bodyText,
  checkBodyLength,
  checkUnusedBody,
  declaredLength,
  NOT_UTF8,
} from "./body.ts";

/**
 * Mounting route contracts. A contract from `@novi/core/api` says a
 * route's path, its inputs, its answer, and who may call it; `route` and
 * `publicRoute` bind a handler to it. Before the handler runs, the helper
 * enforces its `access` (a route for signed-in people checks the session
 * before reading the body) and parses params, query, and body with the
 * contract's schemas, refusing first any text Novi's database cannot hold
 * (`textProblems` in `@novi/core`): no contract and no route says that of
 * itself. With `validateResponses` on (tests) it checks the answer too.
 * Public routes take bodies of at most `PUBLIC_BODY_LIMIT_BYTES`.
 */

/** Largest body a public route (signing in, setup, invitations) reads: anyone may send one. */
export const PUBLIC_BODY_LIMIT_BYTES = 64 * 1024;

/** What each request carries through Hono's context. */
export interface AppEnv {
  Bindings: { incoming?: unknown };
  Variables: {
    request: RequestInfo;
    /** Loaded once, on first use: who the request is from, or null. */
    auth: Promise<Authenticated | null>;
    /** Set on a page Novi serves: the nonce its `<style>` elements carry (`http/web.ts`). */
    styleNonce?: string;
    frameSites?: string[];
    /** The same checked source the page received, for its image policy. */
    baseMap?: BaseMap;
  };
}

export interface Authenticated {
  subject: UserSubject;
  session: SessionInfo | null;
}

/** What a handler of a route that needs a signed-in person receives. */
export interface UserHandlerContext<R extends RouteContract> extends RouteRequest<R> {
  subject: UserSubject;
  session: SessionInfo | null;
  actor: Actor & { subject: UserSubject };
  request: RequestInfo;
  c: Context<AppEnv>;
}

/** What a handler of a public route receives: a subject only if someone is signed in. */
export interface PublicHandlerContext<R extends RouteContract> extends RouteRequest<R> {
  subject: UserSubject | null;
  session: SessionInfo | null;
  request: RequestInfo;
  c: Context<AppEnv>;
}

export interface Router {
  /** Mounts a route of access `user` (the default) or `admin`. */
  route<R extends RouteContract>(
    contract: R,
    handler: (context: UserHandlerContext<R>) => Promise<RouteResponse<R>>,
  ): void;
  /** Mounts a route of access `public`. */
  publicRoute<R extends RouteContract>(
    contract: R,
    handler: (context: PublicHandlerContext<R>) => Promise<RouteResponse<R> | Response>,
    options?: { session: false; beforeBody?: (c: Context<AppEnv>) => Promise<void> },
  ): void;
  /**
   * Mounts a route whose answer is a stream (`contract.stream`), of access
   * `user` or `admin`. The request is parsed and its access enforced as for
   * `route`; the handler then returns the streaming `Response` itself.
   */
  streamRoute<R extends RouteContract>(
    contract: R,
    handler: (context: UserHandlerContext<R>) => Promise<Response>,
  ): void;
}

/**
 * A streamed answer whose body fails after its headers were sent: the
 * failure is logged through the logger, and the connection is closed
 * without the body's end, so the client sees an incomplete answer (a
 * download never looks complete). Left to the Node adapter, the failure
 * would be printed outside the logger. Without the adapter's connection
 * (tests), the body fails as it did.
 */
function guardedStream(response: Response, c: Context<AppEnv>, services: Services): Response {
  const inner = response.body;
  if (inner === null) return response;
  const reader = inner.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch (error) {
          services.logger.warn("A streamed answer ended before it was complete.", {
            requestId: c.get("request")?.requestId,
            path: c.req.path,
            error,
          });
          const outgoing = nodeOutgoing(c.env);
          if (outgoing === null) controller.error(error);
          // The adapter then cancels this body, and the inner one with it.
          else outgoing.destroy();
          return;
        }
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    // Reads the inner body only as the client reads: its own queue keeps the backpressure.
    { highWaterMark: 0 },
  );
  return new Response(body, { status: response.status, headers: response.headers });
}

/** The Node adapter's response (`env.outgoing`), when the app is served by it; null elsewhere. */
function nodeOutgoing(env: unknown): { destroy(): void } | null {
  if (typeof env !== "object" || env === null || !("outgoing" in env)) return null;
  const outgoing = env.outgoing;
  if (typeof outgoing !== "object" || outgoing === null || !("destroy" in outgoing)) return null;
  const destroy = outgoing.destroy;
  return typeof destroy === "function" ? { destroy: () => destroy.call(outgoing) } : null;
}

/** Turns what is wrong, by path, into the `invalid-request` error clients show beside each field. */
export function invalidRequest(
  problems: readonly { path: readonly PropertyKey[]; message: string }[],
  where: string,
): NoviError {
  const issues = problems.slice(0, 20).map((problem) => ({
    path: [where, ...problem.path.map(String)].join("."),
    message: problem.message,
  }));
  const first = issues[0];
  return new NoviError(
    "invalid-request",
    first
      ? `The request is not valid: ${first.message} (${first.path}).`
      : "The request is not valid.",
    { details: { issues: issues as Json } },
  );
}

function parse<T extends z.ZodType>(schema: T, value: unknown, where: string): z.output<T> {
  // Before the schema, whose own refusals can repeat what was sent (a key it does not know).
  const unstorable = textProblems(value, schema);
  if (unstorable.length > 0) throw invalidRequest(unstorable, where);
  const result = schema.safeParse(value);
  if (!result.success) throw invalidRequest(result.error.issues, where);
  return result.data;
}

/** Percent-encoded bytes, together: UTF-8 writes no part of a character as anything else. */
const ENCODED = /(?:%[0-9a-f]{2})+/gi;

/**
 * Refuses a query string whose percent-encoded bytes are not UTF-8: read
 * as text, each would become U+FFFD, which is not what was sent.
 */
function checkEncoding(search: string): void {
  for (const [bytes] of search.matchAll(ENCODED)) {
    try {
      decodeURIComponent(bytes);
    } catch {
      throw new NoviError("invalid-request", NOT_UTF8);
    }
  }
}

/** The query string as an object: one value as a string, repeated keys as a list. */
function queryObject(address: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const url = new URL(address);
  checkEncoding(url.search);
  for (const [key, value] of url.searchParams) {
    const existing = out[key];
    out[key] =
      existing === undefined
        ? value
        : [...(Array.isArray(existing) ? existing : [existing]), value];
  }
  return out;
}

async function readJson(c: Context<AppEnv>, limit: number): Promise<unknown> {
  const text = await bodyText(c, limit);
  if (text === null) throw new NoviError("invalid-request", BODY_CUT_SHORT);
  if (text.trim() === "") return undefined;
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) {
    throw new NoviError(
      "invalid-request",
      "Send the body as JSON, with Content-Type: application/json.",
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new NoviError("invalid-request", "The body is not valid JSON.");
  }
}

/**
 * Who a request is from: a session cookie's live session and its active
 * person. Loaded at most once per request.
 */
export function authenticate(
  services: Services,
  c: Context<AppEnv>,
): Promise<Authenticated | null> {
  const cached = c.get("auth");
  if (cached) return cached;
  const loading = (async () => {
    const token = getCookie(c, sessionCookieName(services.config.site.secure));
    if (!token) return null;
    const session = await resolveSession(services, token);
    if (!session) return null;
    const subject = await loadUserSubject(services.db, session.userId, session.id);
    return subject ? { subject, session } : null;
  })();
  c.set("auth", loading);
  return loading;
}

/** Who a request is from, refusing it when no one is signed in or an administrator is needed. */
async function requireUser(
  services: Services,
  c: Context<AppEnv>,
  contract: RouteContract,
): Promise<Authenticated> {
  const auth = await authenticate(services, c);
  if (!auth) {
    throw new NoviError("unauthenticated", "Sign in to continue. Your session may have ended.");
  }
  if (contract.access === "admin" && !isAdministrator(auth.subject)) {
    throw new NoviError("forbidden", "Only administrators can do this.");
  }
  return auth;
}

/** A request's params, query, and body, parsed with the contract's schemas. */
async function parseInput<R extends RouteContract>(
  contract: R,
  c: Context<AppEnv>,
  limit = BODY_LIMIT_BYTES,
): Promise<RouteRequest<R>> {
  if (
    !contract.body &&
    contract.path !== uploadRoutes.part.path &&
    declaredLength(c.req.raw) === null
  ) {
    await checkUnusedBody(c, limit);
  }
  return {
    params: contract.params ? parse(contract.params, c.req.param(), "params") : undefined,
    query: contract.query ? parse(contract.query, queryObject(c.req.url), "query") : undefined,
    body: contract.body ? parse(contract.body, await readJson(c, limit), "body") : undefined,
  } as RouteRequest<R>;
}

/** Install the API-wide header check and provide the routes that enforce each contract. */
export function createRouter(app: Hono<AppEnv>, services: Services): Router {
  const publicRoutes = new Set<string>();
  // A part's declaration is checked with its reservation after sign-in. Elsewhere, if
  // the API-wide check refuses before the route runs, report that route's actual limit.
  app.use(
    "/api/*",
    except(uploadRoutes.part.path, async (c, next) => {
      if ((declaredLength(c.req.raw) ?? 0) > BODY_LIMIT_BYTES) {
        const isPublic = matchedRoutes(c).some(({ method, path }) =>
          publicRoutes.has(`${method} ${path}`),
        );
        throw new BodyTooLarge(isPublic ? PUBLIC_BODY_LIMIT_BYTES : BODY_LIMIT_BYTES);
      }
      await next();
    }),
  );

  /** Mounts `run`, which reads the request itself, and checks its answer against the contract. */
  const mount = <R extends RouteContract>(
    contract: R,
    run: (c: Context<AppEnv>) => Promise<RouteResponse<R> | Response>,
  ) => {
    if (!contract.path.startsWith("/api/v1/")) {
      throw new Error(`Route ${contract.path} must start with /api/v1/.`);
    }
    app.on(contract.method, contract.path, async (c) => {
      const result = await run(c);
      if (result instanceof Response) return guardedStream(result, c, services);
      if (services.validateResponses) {
        const checked = contract.response.safeParse(result);
        if (!checked.success) {
          throw new Error(
            `The answer of ${contract.method} ${contract.path} does not match its contract: ${JSON.stringify(checked.error.issues.slice(0, 5))}`,
          );
        }
      }
      return c.json(result as Json, 200 as ContentfulStatusCode);
    });
  };

  return {
    route(contract, handler) {
      if (contract.access === "public") {
        throw new Error(`Route ${contract.path} is public: mount it with publicRoute.`);
      }
      if (contract.stream !== undefined) {
        throw new Error(`Route ${contract.path} streams: mount it with streamRoute.`);
      }
      mount(contract, async (c) => {
        const auth = await requireUser(services, c, contract);
        const input = await parseInput(contract, c);
        const request = c.get("request");
        return handler({
          ...input,
          subject: auth.subject,
          session: auth.session,
          actor: { subject: auth.subject, request },
          request,
          c,
        });
      });
    },

    streamRoute(contract, handler) {
      if (contract.stream === undefined || contract.access === "public") {
        throw new Error(`Route ${contract.path} is not a signed-in stream: mount it with route.`);
      }
      if (!contract.path.startsWith("/api/v1/")) {
        throw new Error(`Route ${contract.path} must start with /api/v1/.`);
      }
      app.on(contract.method, contract.path, async (c) => {
        const auth = await requireUser(services, c, contract);
        const input = await parseInput(contract, c);
        const request = c.get("request");
        const response = await handler({
          ...input,
          subject: auth.subject,
          session: auth.session,
          actor: { subject: auth.subject, request },
          request,
          c,
        });
        return guardedStream(response, c, services);
      });
    },

    publicRoute(contract, handler, options) {
      if (contract.access !== "public") {
        throw new Error(`Route ${contract.path} is not public: mount it with route.`);
      }
      publicRoutes.add(`${contract.method} ${contract.path}`);
      mount(contract, async (c) => {
        checkBodyLength(c.req.raw, PUBLIC_BODY_LIMIT_BYTES);
        await options?.beforeBody?.(c);
        const input = await parseInput(contract, c, PUBLIC_BODY_LIMIT_BYTES);
        const auth = options?.session === false ? null : await authenticate(services, c);
        return handler({
          ...input,
          subject: auth?.subject ?? null,
          session: auth?.session ?? null,
          request: c.get("request"),
          c,
        });
      });
    },
  };
}
