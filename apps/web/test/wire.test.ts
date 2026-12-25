import {
  authRoutes,
  groupRoutes,
  newId,
  type RouteContract,
  routeUrl,
  runRoutes,
  userRoutes,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import { ok, readRequest, Wire } from "./wire.ts";

/**
 * The fake server every test of the app sends its requests through refuses
 * text the server's database cannot hold as the server does: before the
 * fake acts on the request, by its path, through the rule in `core`.
 */

const REFUSED =
  "This holds a character that cannot be saved: the hidden character U+0000. Remove it, or type the text again.";

function send(route: RouteContract, input: { params?: object; query?: object; body?: unknown }) {
  const url = routeUrl(route.path, input.params as never, input.query as never);
  return readRequest(url, {
    method: route.method,
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

/** What the fake refused, or null when it read the request. */
async function refusal(answer: ReturnType<typeof readRequest>) {
  return answer instanceof Response ? { status: answer.status, ...(await answer.json()) } : null;
}

describe("a request to the fake server", () => {
  it("is refused for text that cannot be saved, in its body, its query, and its path", async () => {
    const id = newId();
    const cases = [
      [groupRoutes.create, { body: { name: "Named", description: "a\0b" } }, "body.description"],
      [authRoutes.signIn, { body: { email: "a\0@example.com", password: "p" } }, "body.email"],
      [userRoutes.get, { params: { id: `${id}\0` } }, "params.id"],
      [userRoutes.list, { query: { q: "a\0" } }, "query.q"],
      [runRoutes.fieldValues, { params: { id: `${id}\0` }, query: {} }, "params.id"],
    ] as const;
    for (const [route, input, path] of cases) {
      expect(await refusal(send(route, input)), path).toEqual({
        status: 400,
        error: {
          code: "invalid-request",
          message: `The request is not valid: ${REFUSED} (${path}).`,
          details: { issues: [{ path, message: REFUSED }] },
        },
      });
    }
    const half = await refusal(send(groupRoutes.create, { body: { name: "Half \ud83d" } }));
    expect(half).toMatchObject({ error: { details: { issues: [{ path: "body.name" }] } } });
  });

  it("is read when the text can be saved, or is not saved", () => {
    const query = { search: "a\0" };
    for (const request of [
      send(groupRoutes.create, { body: { name: "Named", description: "é 😀\n" } }),
      send(authRoutes.signIn, { body: { email: "a@example.com", password: "p\0" } }),
      send(runRoutes.fieldValues, { params: { id: newId() }, query }),
    ])
      expect(request).not.toBeInstanceOf(Response);
  });

  it("never reaches what the fake keeps when it is refused", async () => {
    const wire = new Wire(() => ok({}));
    const sent = (description: string) =>
      wire.fetch(groupRoutes.create.path, {
        method: "POST",
        body: JSON.stringify({ name: "Named", description }),
      });
    expect((await sent("a\0")).status).toBe(400);
    expect(wire.calls).toEqual([]);
    expect((await sent("a")).status).toBe(200);
    expect(wire.calls).toHaveLength(1);
  });
});
