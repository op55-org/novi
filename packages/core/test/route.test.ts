import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineRoute, type RouteInput, type RouteRequest, routeUrl } from "../src/index.ts";

const withEverything = defineRoute({
  method: "POST",
  path: "/api/v1/things/:id",
  params: z.object({ id: z.string() }),
  query: z.object({ q: z.string().optional() }),
  body: z.object({ name: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

const bare = defineRoute({
  method: "GET",
  path: "/api/v1/things",
  response: z.object({ ok: z.boolean() }),
});

describe("route types", () => {
  it("give handlers the parts a contract declares, and undefined for the others", () => {
    expectTypeOf<RouteRequest<typeof withEverything>["params"]>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<RouteRequest<typeof withEverything>["body"]>().toEqualTypeOf<{ name: string }>();
    expectTypeOf<RouteRequest<typeof bare>["params"]>().toEqualTypeOf<undefined>();
    expectTypeOf<RouteRequest<typeof bare>["body"]>().toEqualTypeOf<undefined>();
  });

  it("make callers pass the params and body a contract declares", () => {
    expectTypeOf<RouteInput<typeof withEverything>>().toEqualTypeOf<
      { params: { id: string } } & { query?: { q?: string | undefined } } & {
        body: { name: string };
      }
    >();
    expectTypeOf<RouteInput<typeof bare>>().toEqualTypeOf<
      { params?: undefined } & { query?: undefined } & { body?: undefined }
    >();
  });
});

describe("routeUrl", () => {
  it("fills params and appends the query", () => {
    expect(
      routeUrl("/api/v1/things/:id", { id: "a b" }, { q: "x", n: [1, 2], skip: undefined }),
    ).toBe("/api/v1/things/a%20b?q=x&n=1&n=2");
  });
});
