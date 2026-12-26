import type { z } from "zod";

/**
 * Route contracts: one definition of each API route, read by the server (to
 * validate requests and type handlers) and by the web app (to type calls).
 *
 * ```ts
 * export const getQuestion = defineRoute({
 *   method: "GET",
 *   path: "/api/questions/:id",
 *   params: z.object({ id: idSchema }),
 *   response: questionSchema,
 * });
 * ```
 *
 * A route answers with `response` and status 200, or with an `ErrorBody` and
 * the status of its code. Bodies are JSON unless `stream` says otherwise.
 * A streaming route also answers with status 200 once its request is
 * accepted; what goes wrong after that arrives as values in the stream.
 *
 * Params, query, and body are read by the server's router, which first
 * refuses text Novi's database cannot hold (`storable.ts`), whatever the
 * schemas say: a contract has nothing to add for it. One whose request is
 * not saved, or that asks for a password, says so (`textUse`).
 */
export interface RouteContract<
  Params extends z.ZodType = z.ZodType,
  Query extends z.ZodType = z.ZodType,
  Body extends z.ZodType = z.ZodType,
  Response extends z.ZodType = z.ZodType,
> {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Starts with `/api/`; `:name` segments are `params`. */
  path: string;
  /** The path's `:name` segments. */
  params?: Params;
  /** The query string. Values arrive as strings: coerce in the schema. */
  query?: Query;
  /** The JSON body. */
  body?: Body;
  response: Response;
  /**
   * How the answer is sent when it is not one JSON body:
   *
   * - `ndjson` is `application/x-ndjson`, one `response` value per line,
   *   written as each is ready.
   * - `file` is a file to save, written as it is read: its type and name are
   *   in `Content-Type` and `Content-Disposition`. A request refused before
   *   the file starts answers with an `ErrorBody` like any route; a failure
   *   after that breaks the stream, so the file is never taken for whole.
   */
  stream?: "ndjson" | "file" | undefined;
  /** Who may call it; the server refuses others before the handler runs. `user` when absent. */
  access?: "public" | "user" | "admin";
  /** One line saying what the route does, for the API reference. */
  summary?: string;
}

/** Declares a route. It returns its argument, typed. */
export function defineRoute<
  Params extends z.ZodType = z.ZodUndefined,
  Query extends z.ZodType = z.ZodUndefined,
  Body extends z.ZodType = z.ZodUndefined,
  Response extends z.ZodType = z.ZodType,
>(
  route: RouteContract<Params, Query, Body, Response>,
): RouteContract<Params, Query, Body, Response> {
  return route;
}

/**
 * A part of a contract that was given. `params`, `query`, and `body` are
 * optional properties, so `R["params"]` includes `undefined`; a part that
 * was not given is `z.ZodUndefined` (the default of `defineRoute`).
 */
type Part<T> = Exclude<T, undefined>;
type Given<T> = [Part<T>] extends [z.ZodUndefined]
  ? false
  : Part<T> extends z.ZodType
    ? true
    : false;
type InputOf<T> = Part<T> extends z.ZodType ? z.input<Part<T>> : undefined;
type OutputOf<T> =
  Given<T> extends true ? (Part<T> extends z.ZodType ? z.output<Part<T>> : undefined) : undefined;

/** What a caller passes: the route's params, query, and body, as written before validation. */
export type RouteInput<R extends RouteContract> = (Given<R["params"]> extends true
  ? { params: InputOf<R["params"]> }
  : { params?: undefined }) &
  (Given<R["query"]> extends true ? { query?: InputOf<R["query"]> } : { query?: undefined }) &
  (Given<R["body"]> extends true
    ? // A body its contract takes as absent (one with defaults throughout) may be left out.
      undefined extends InputOf<R["body"]>
      ? { body?: InputOf<R["body"]> }
      : { body: InputOf<R["body"]> }
    : { body?: undefined });

/** What a handler receives: the same, validated. */
export interface RouteRequest<R extends RouteContract> {
  params: OutputOf<R["params"]>;
  query: OutputOf<R["query"]>;
  body: OutputOf<R["body"]>;
}

/** What the route answers with. */
export type RouteResponse<R extends RouteContract> = z.output<R["response"]>;

/** A route's path with its params filled in and its query appended. */
export function routeUrl(
  path: string,
  params?: Record<string, string | number>,
  query?: Record<string, unknown>,
): string {
  let url = path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name: string) => {
    const value = params?.[name];
    if (value === undefined) throw new Error(`Route ${path} needs the parameter "${name}".`);
    return encodeURIComponent(String(value));
  });
  if (query) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) for (const item of value) search.append(key, String(item));
      else search.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    const text = search.toString();
    if (text) url += `?${text}`;
  }
  return url;
}
