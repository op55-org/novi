import { describe, expect, it } from "vitest";
import { routeUrl } from "../src/index.ts";

describe("routeUrl", () => {
  it("fills params and appends the query", () => {
    expect(
      routeUrl("/api/v1/things/:id", { id: "a b" }, { q: "x", n: [1, 2], skip: undefined }),
    ).toBe("/api/v1/things/a%20b?q=x&n=1&n=2");
  });
});
