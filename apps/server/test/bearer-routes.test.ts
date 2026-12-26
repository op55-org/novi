import * as core from "@novi/core";
import { authRoutes, type RouteContract, routeUrl } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import { createTestServer, ORIGIN, type TestServer } from "./support/server.ts";

/**
 * A token for agents is read by the agents' endpoint alone (`agents/mcp.ts`).
 * Every route contract `@novi/core` exports is called with an
 * administrator's token of every scope and no session, and must answer as
 * it does with no credentials at all: a route that came to accept a bearer
 * token, by a change anywhere in how requests are signed in, fails here.
 */

let server: TestServer;
let secret: string;

/** An id no row has, for every `:name` segment. */
const ID = "00000000-0000-7000-8000-00000000abcd";

/** Every route contract `@novi/core` exports, in its `…Routes` groups. */
function contracts(): { name: string; route: RouteContract }[] {
  const found: { name: string; route: RouteContract }[] = [];
  for (const [group, value] of Object.entries(core)) {
    if (!group.endsWith("Routes") || typeof value !== "object" || value === null) continue;
    for (const [name, route] of Object.entries(value as Record<string, unknown>)) {
      if (typeof route === "object" && route !== null && "path" in route && "method" in route) {
        found.push({ name: `${group}.${name}`, route: route as RouteContract });
      }
    }
  }
  return found;
}

beforeAll(async () => {
  server = await createTestServer();
  const admin = await server.setupAdmin();
  await turnOnAgents(admin, { results: "rows" });
  secret = (await makeToken(admin, ["data:read", "data:sql", "drafts:write", "content:publish"]))
    .secret;
});

afterAll(async () => {
  await server?.stop();
});

describe("a bearer token on the app's own routes", () => {
  it("is read by no route contract: each answers as with no credentials", async () => {
    const all = contracts();
    // Every group is found: far more routes than a mistake in the walk would leave.
    expect(all.length).toBeGreaterThan(100);
    const differ: string[] = [];
    for (const { name, route } of all) {
      const params: Record<string, string> = {};
      for (const match of route.path.matchAll(/:([A-Za-z]+)/g)) params[match[1] ?? ""] = ID;
      const send = async (headers: Record<string, string>) => {
        const write = route.method !== "GET";
        const response = await server.app.request(
          routeUrl(route.path, params),
          {
            method: route.method,
            headers: {
              // What the app's own pages send with a change, so only the credentials differ.
              ...(write
                ? { origin: ORIGIN, "x-novi-request": "1", "content-type": "application/json" }
                : {}),
              ...headers,
            },
            ...(write ? { body: "{}" } : {}),
          },
          { incoming: { socket: { remoteAddress: "198.51.100.9" } } },
        );
        await response.arrayBuffer();
        return response.status;
      };
      const bare = await send({});
      const withToken = await send({ authorization: `Bearer ${secret}` });
      const access = route.access ?? "user";
      if (access === "public" ? withToken !== bare : withToken !== 401) {
        differ.push(`${name} (${access}): ${bare} with nothing, ${withToken} with a token`);
      }
    }
    expect(differ).toEqual([]);
  });

  it("names nobody in the sign-in state, which names a session's person", async () => {
    const client = server.client();
    const bare = await client.ok(authRoutes.status, {});
    const headers = { authorization: `Bearer ${secret}` };
    const withToken = await client.ok(authRoutes.status, {}, { headers });
    expect(withToken).toEqual(bare);
    expect(withToken.signedIn).toBe(false);
    expect("me" in withToken).toBe(false);
  });
});
