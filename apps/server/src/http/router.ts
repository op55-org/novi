import {
  type Json,
  NoviError,
  type RouteContract,
  type RouteRequest,
  type RouteResponse,
} from "@novi/core";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { resolveSession, type SessionInfo, sessionCookieName } from "../identity/sessions.ts";
import { loadUserSubject, type UserSubject } from "../identity/subject.ts";
import type { Actor, RequestInfo, Services } from "../services.ts";

/**
 * Mounting route contracts. A contract from `@novi/core/api` says a
 * route's path, its inputs, its answer, and who may call it; `route` and
 * `publicRoute` bind a handler to it. Before the handler runs, the helper
 * enforces its `access` (a route for signed-in people checks the session
 * before reading the body) and parses params, query, and body with the
 * contract's schemas; with `validateResponses` on (tests) it checks the
 * answer too. Public routes take bodies of at most `PUBLIC_BODY_LIMIT_BYTES`.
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
    handler: (context: PublicHandlerContext<R>) => Promise<RouteResponse<R>>,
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

/** Turns zod issues into the `invalid-request` error clients show beside each field. */
export function invalidRequest(error: z.ZodError, where: string): NoviError {
  const issues = error.issues.slice(0, 20).map((issue) => ({
    path: [where, ...issue.path.map(String)].join("."),
    message: issue.message,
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
  const result = schema.safeParse(value);
  if (!result.success) throw invalidRequest(result.error, where);
  return result.data;
}

/** The query string as an object: one value as a string, repeated keys as a list. */
function queryObject(url: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of new URL(url).searchParams) {
    const existing = out[key];
    out[key] =
      existing === undefined
        ? value
        : [...(Array.isArray(existing) ? existing : [existing]), value];
  }
  return out;
}

async function readBody(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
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
  if (contract.access === "admin" && !auth.subject.isAdmin) {
    throw new NoviError("forbidden", "Only administrators can do this.");
  }
  return auth;
}

/** A request's params, query, and body, parsed with the contract's schemas. */
async function parseInput<R extends RouteContract>(
  contract: R,
  c: Context<AppEnv>,
): Promise<RouteRequest<R>> {
  return {
    params: contract.params ? parse(contract.params, c.req.param(), "params") : undefined,
    query: contract.query ? parse(contract.query, queryObject(c.req.url), "query") : undefined,
    body: contract.body ? parse(contract.body, await readBody(c), "body") : undefined,
  } as RouteRequest<R>;
}

export function createRouter(app: Hono<AppEnv>, services: Services): Router {
  /** Mounts `run`, which reads the request itself, and checks its answer against the contract. */
  const mount = <R extends RouteContract>(
    contract: R,
    run: (c: Context<AppEnv>) => Promise<RouteResponse<R>>,
    limit?: number,
  ) => {
    if (!contract.path.startsWith("/api/v1/")) {
      throw new Error(`Route ${contract.path} must start with /api/v1/.`);
    }
    const answer = async (c: Context<AppEnv>) => {
      const result = await run(c);
      if (services.validateResponses) {
        const checked = contract.response.safeParse(result);
        if (!checked.success) {
          throw new Error(
            `The answer of ${contract.method} ${contract.path} does not match its contract: ${JSON.stringify(checked.error.issues.slice(0, 5))}`,
          );
        }
      }
      return c.json(result as Json, 200 as ContentfulStatusCode);
    };
    if (limit === undefined) app.on(contract.method, contract.path, answer);
    else app.on(contract.method, contract.path, smallBodies(limit), answer);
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

    publicRoute(contract, handler) {
      if (contract.access !== "public") {
        throw new Error(`Route ${contract.path} is not public: mount it with route.`);
      }
      mount(
        contract,
        async (c) => {
          const input = await parseInput(contract, c);
          const auth = await authenticate(services, c);
          return handler({
            ...input,
            subject: auth?.subject ?? null,
            session: auth?.session ?? null,
            request: c.get("request"),
            c,
          });
        },
        PUBLIC_BODY_LIMIT_BYTES,
      );
    },
  };
}

/** Refuses a body larger than `maxSize` bytes before it is read. */
function smallBodies(maxSize: number) {
  return bodyLimit({
    maxSize,
    onError: () => {
      throw new NoviError("invalid-request", "The request is too large.");
    },
  });
}
