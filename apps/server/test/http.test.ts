import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authRoutes, collectionRoutes, healthRoutes, meRoutes, runRoutes } from "@novi/core";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents } from "../src/db/schema.ts";
import { PUBLIC_BODY_LIMIT_BYTES } from "../src/http/router.ts";
import { createTestServer, type TestServer } from "./support/server.ts";

describe("serving the web app", () => {
  let server: TestServer;
  let dist: string;

  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), "novi-web-"));
    await mkdir(join(dist, "assets"));
    await writeFile(
      join(dist, "index.html"),
      "<!doctype html><title>Novi</title><div id=app></div>",
    );
    await writeFile(join(dist, "assets", "app-1a2b3c.js"), "console.log('novi')");
    server = await createTestServer({ webDist: dist });
  });
  afterAll(async () => {
    await server.stop();
    await rm(dist, { recursive: true, force: true });
  });

  it("serves files, with long caching for hashed assets", async () => {
    const asset = await server.app.request("/assets/app-1a2b3c.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log('novi')");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  it("answers the app's own paths with index.html, not cached", async () => {
    for (const path of ["/", "/collection/0193", "/question/new", "/admin/people"]) {
      const response = await server.app.request(path);
      expect(response.status, path).toBe(200);
      expect(await response.text()).toContain("<div id=app>");
      if (path !== "/") expect(response.headers.get("cache-control")).toBe("no-cache");
    }
  });

  it("never answers API paths with the app", async () => {
    const response = await server.app.request("/api/v1/unknown");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not-found" } });
    const missing = await server.app.request("/assets/missing.js");
    expect(await missing.text()).toContain("<div id=app>");
  });

  it("refuses paths that climb out of the build", async () => {
    const response = await server.app.request("/../package.json");
    expect(await response.text()).not.toContain("@novi/server");
  });
});

describe("an HTTPS site behind a proxy", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await createTestServer({
      env: { NOVI_SITE_URL: "https://bi.example.com", NOVI_TRUSTED_PROXIES: "10.0.0.0/8" },
    });
  });
  afterAll(() => server.stop());

  it("marks the session cookie Secure and pins it to the host", async () => {
    await server.setupAdmin();
    const client = server.client({ ip: "10.0.0.7" });
    const result = await client.call(
      authRoutes.signIn,
      { body: { email: "admin@example.com", password: "correct horse" } },
      { headers: { "x-forwarded-for": "198.51.100.23, 10.0.0.3" } },
    );
    expect(result.status).toBe(200);
    const cookie = result.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-novi_session=/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Domain=/i);
    await client.ok(meRoutes.get, {});
    const [event] = await server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "session.sign-in"))
      .orderBy(desc(auditEvents.at));
    expect(event?.ipAddress).toBe("198.51.100.23");
  });

  it("sends Strict-Transport-Security and checks the HTTPS origin", async () => {
    const live = await server.client().call(healthRoutes.live, {});
    expect(live.headers.get("strict-transport-security")).toMatch(/max-age=/);
    await server
      .client()
      .fails(authRoutes.signOut, {}, "forbidden", { origin: "http://bi.example.com" });
  });
});

describe("a plain HTTP site", () => {
  it("sends no Strict-Transport-Security", async () => {
    const server = await createTestServer();
    const live = await server.client().call(healthRoutes.live, {});
    expect(live.headers.get("strict-transport-security")).toBeNull();
    await server.stop();
  });
});

describe("reading request bodies", () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await createTestServer();
  });
  afterAll(() => server.stop());

  it("checks the session before reading the body of a route that needs one", async () => {
    const anonymous = server.client();
    // A body that is not valid for the route: the missing session is what answers.
    await anonymous.fails(
      collectionRoutes.create,
      { body: { nope: "x".repeat(1000) } as never },
      "unauthenticated",
    );
    await anonymous.fails(
      runRoutes.adHoc,
      { body: { query: "not a query" } as never },
      "unauthenticated",
    );
  });

  it("reads small bodies only on routes anyone may call", async () => {
    const error = await server
      .client()
      .fails(
        authRoutes.signIn,
        { body: { email: "a@example.com", password: "x".repeat(PUBLIC_BODY_LIMIT_BYTES) } },
        "invalid-request",
      );
    expect(error.message).toBe("The request is too large.");
  });
});
