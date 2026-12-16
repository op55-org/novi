import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authRoutes,
  type BaseMap,
  collectionRoutes,
  healthRoutes,
  meRoutes,
  publicLinkRoutes,
  runRoutes,
  settingsRoutes,
} from "@novi/core";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, settings } from "../src/db/schema.ts";
import { PUBLIC_BODY_LIMIT_BYTES } from "../src/http/router.ts";
import { createTestServer, type TestServer } from "./support/server.ts";

/** The policy of every response that is not a page. */
const API_POLICY =
  "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' blob:; object-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'; style-src-attr 'none'; worker-src 'self'";

/** A built page as Vite writes it, with the style nonce's placeholder in its meta tag. */
const BUILT_PAGE = [
  "<!doctype html><html><head>",
  '<meta name="novi-style-nonce" nonce="NONCE_PLACEHOLDER" />',
  '<script src="/theme.js"></script>',
  '<script type="module" crossorigin src="/assets/app-1a2b3c.js"></script>',
  '<link rel="stylesheet" crossorigin href="/assets/app-4d5e6f.css">',
  "<title>Novi</title></head><body><div id=app></div></body></html>",
].join("\n");

describe("serving the web app", () => {
  let server: TestServer;
  let dist: string;

  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), "novi-web-"));
    await mkdir(join(dist, "assets"));
    await writeFile(join(dist, "index.html"), BUILT_PAGE);
    await writeFile(join(dist, "public.html"), BUILT_PAGE.replace("id=app", "id=visitor"));
    await writeFile(join(dist, "assets", "app-1a2b3c.js"), "console.log('novi')");
    await writeFile(join(dist, "theme.js"), "/* theme */");
    server = await createTestServer({ webDist: dist });
  });
  afterAll(async () => {
    await server.stop();
    await rm(dist, { recursive: true, force: true });
  });

  it("only the visitor page allows the configured frame sites", async () => {
    const admin = await server.setupAdmin();
    const closed = await server.app.request("/public");
    expect(closed.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(closed.headers.get("x-frame-options")).toBe("DENY");
    await admin.ok(publicLinkRoutes.configure, {
      body: {
        version: 1,
        enabled: true,
        revision: 0,
        origins: ["https://example.org", "https://wall.example:8443"],
      },
    });
    const page = await server.app.request("/public");
    expect(await page.text()).toContain("id=visitor");
    expect(page.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://example.org https://wall.example:8443;",
    );
    expect(page.headers.has("x-frame-options")).toBe(false);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(page.headers.get("cache-control")).toBe("no-store");
    for (const path of ["/", "/admin", "/api/v1/public/page"]) {
      const other = await server.app.request(path);
      expect(other.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(other.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  it("serves files, with long caching for hashed assets", async () => {
    const asset = await server.app.request("/assets/app-1a2b3c.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log('novi')");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset.headers.get("content-security-policy")).toBe(API_POLICY);
  });

  it("answers the app's own paths with the page, never stored", async () => {
    for (const path of ["/", "/index.html", "/collection/0193", "/question/new", "/admin/people"]) {
      const response = await server.app.request(path);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain("<div id=app>");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
    }
  });

  it("never answers with the page where no page is: discovery, the agents' endpoint, the API", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
      "/.well-known/anything/at/all",
      "/mcp/tools",
      "/api/v1/nothing-here",
    ]) {
      const response = await server.app.request(path);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("<div id=app>");
    }
  });

  it("gives each page a style nonce of its own, which its policy names", async () => {
    const nonces = [];
    for (const path of ["/", "/question/new"]) {
      const response = await server.app.request(path);
      const page = await response.text();
      const policy = response.headers.get("content-security-policy") ?? "";
      const named = /style-src 'self' 'nonce-([A-Za-z0-9+/]{22}==)';/.exec(policy)?.[1];
      expect(named, path).toBeDefined();
      expect(page).not.toContain("NONCE_PLACEHOLDER");
      // On the meta tag the app reads it from, and on no other tag: never on a script.
      expect(page).toContain(`<meta name="novi-style-nonce" nonce="${named}"`);
      expect(page.split("nonce=")).toHaveLength(2);
      // Only styles take it: scripts and everything else are as for any response.
      expect(policy.replace(` 'nonce-${named}'`, "")).toBe(API_POLICY);
      nonces.push(named);
    }
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  it("never serves the page as a file, whatever the case of its name", async () => {
    for (const path of ["/index.html", "/Index.html", "/INDEX.HTML", "/index.HTML"]) {
      const response = await server.app.request(path);
      const page = await response.text();
      const policy = response.headers.get("content-security-policy") ?? "";
      expect(page, path).toContain("<div id=app>");
      expect(page, path).not.toContain("NONCE_PLACEHOLDER");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(policy, path).toMatch(/style-src 'self' 'nonce-[A-Za-z0-9+/]{22}=='/);
    }
  });

  it("serves the build's other files at the top by their names", async () => {
    const theme = await server.app.request("/theme.js");
    expect(await theme.text()).toBe("/* theme */");
    expect(theme.headers.get("cache-control")).not.toBe("no-store");
    // Another spelling is not that file, but a path of the app.
    const other = await server.app.request("/Theme.js");
    expect(await other.text()).toContain("<div id=app>");
  });

  it("answers the API with the same policy as before, naming no nonce", async () => {
    const live = await server.client().call(healthRoutes.live, {});
    expect(live.headers.get("content-security-policy")).toBe(API_POLICY);
    const missing = await server.app.request("/api/v1/unknown");
    expect(missing.headers.get("content-security-policy")).toBe(API_POLICY);
  });

  it("never answers API paths with the app, nor stores the page for a missing asset", async () => {
    const response = await server.app.request("/api/v1/unknown");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not-found" } });
    const missing = await server.app.request("/assets/missing.js");
    expect(await missing.text()).toContain("<div id=app>");
    expect(missing.headers.get("cache-control")).toBe("no-store");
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
    expect(error.message).toBe(
      "The request is too large. Remove some content to fit within 64 KiB (65,536 bytes), then try again.",
    );
  });
});

describe("the instance's base map", () => {
  let server: TestServer;
  let other: TestServer;
  let admin: Awaited<ReturnType<TestServer["setupAdmin"]>>;
  let viewer: typeof admin;
  let dist: string;
  const map: BaseMap = {
    version: 1,
    tiles: "https://Tiles.example:443/{z}/{x}/{y}{r}.png",
    attribution: { text: '© "Charts" </head><script>', url: "https://credit.example/" },
  };
  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), "novi-base-map-"));
    await writeFile(join(dist, "index.html"), BUILT_PAGE);
    await writeFile(join(dist, "public.html"), BUILT_PAGE.replace("id=app", "id=visitor"));
    server = await createTestServer({
      webDist: dist,
      env: { NOVI_BASE_MAP_LOOPBACK_HTTP: "127.0.0.1:3186" },
    });
    other = await createTestServer({ webDist: dist, database: server.database });
    admin = await server.setupAdmin();
    viewer = await server.addUser(admin, { email: "viewer@example.com", name: "A Viewer" });
  });
  afterAll(async () => {
    await other.close();
    await server.stop();
    await rm(dist, { recursive: true, force: true });
  });

  async function save(baseMap: BaseMap | null) {
    const { revision } = await admin.ok(settingsRoutes.get, {});
    return admin.ok(settingsRoutes.update, { body: { revision, baseMap } });
  }

  it("allows everyone just the map, and only administrators to change it at its revision", async () => {
    const saved = await save(map);
    const revision = saved.revision;
    for (const [client, read, write] of [
      [server.client(), 401, 401],
      [viewer, 200, 403],
      [admin, 200, 200],
    ] as const) {
      expect(await client.ok(settingsRoutes.baseMap, {})).toEqual({ baseMap: map });
      expect((await client.call(settingsRoutes.get, {})).status).toBe(read);
      expect(
        (await client.call(settingsRoutes.update, { body: { revision, baseMap: null } })).status,
      ).toBe(write);
    }
    await admin.fails(settingsRoutes.update, { body: { revision, baseMap: map } }, "conflict");
    expect(await viewer.ok(settingsRoutes.baseMap, {})).toEqual({ baseMap: null });
  });

  async function page(app: TestServer, expected: BaseMap | null, origins: string) {
    const response = await app.app.request("/dashboard/shared");
    const html = await response.text();
    const nonce = /nonce="([^"]+)"/.exec(html)?.[1];
    expect(nonce).toBeDefined();
    const policy = API_POLICY.replace(
      "style-src 'self'",
      `style-src 'self' 'nonce-${nonce}'`,
    ).replace("blob:", origins ? `blob: ${origins}` : "blob:");
    expect(response.headers.get("content-security-policy")).toBe(policy);
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(html).not.toContain(map.attribution.text);
    const encoded = /name="novi-base-map" content="([^"]*)"/.exec(html)?.[1];
    expect(encoded ? JSON.parse(decodeURIComponent(encoded)) : null).toEqual(expected);
  }

  it("reads each change on the next page on either server, with only the parsed origins in img-src", async () => {
    for (const [source, origins] of [
      [null, ""],
      [map, "https://tiles.example"],
      [
        { ...map, tiles: "https://xn--bcher-kva.example:8443/{x}/{y}/{z}" },
        "https://xn--bcher-kva.example:8443",
      ],
      [{ ...map, tiles: "https://192.0.2.1:443/{x}/{y}/{z}" }, "https://192.0.2.1"],
      [
        { ...map, tiles: "https://tiles.example/{z}/{x}/{y};script-src%20*?key=%0D%0Avalue" },
        "https://tiles.example",
      ],
      [
        { ...map, darkTiles: "https://night.example:8443/?x={x}&y={y}&z={z}" },
        "https://tiles.example https://night.example:8443",
      ],
      [
        {
          ...map,
          tiles: "https://{s}.example/{z}/{x}/{y}",
          darkTiles: "https://{s}.night.example/{z}/{x}/{y}",
          subdomains: ["a", "b"],
        },
        "https://a.example https://b.example https://a.night.example https://b.night.example",
      ],
      [
        { ...map, darkTiles: "https://{s}.example/{z}/{x}/{y}", subdomains: ["tiles", "b"] },
        "https://tiles.example https://b.example",
      ],
      [null, ""],
    ] satisfies [BaseMap | null, string][]) {
      await save(source);
      await page(server, source, origins);
      await page(other, source, origins);
    }
  });

  it("gives a visitor's page no map and no tile origin", async () => {
    await save(map);
    await page(server, map, "https://tiles.example");
    const response = await server.app.request("/public");
    const html = await response.text();
    expect(html).toContain("id=visitor");
    expect(html).not.toContain("novi-base-map");
    expect(response.headers.get("content-security-policy")).toContain("img-src 'self' blob:;");
    await save(null);
  });

  it("refuses each unsafe address at its field, for the public and request hosts", async () => {
    // app.request serves relative URLs on localhost. The public address is novi.test.
    const split = {
      ...map,
      tiles: "https://{s}.test:8443/{x}/{y}/{z}",
      subdomains: ["other", "NOVI"],
      darkTiles: "https://localhost:3186/{x}/{y}/{z}",
    };
    const { revision } = await save(split);
    const problem = await admin.fails(
      settingsRoutes.update,
      {
        body: { revision, baseMap: { ...split, crossOrigin: null } },
      },
      "invalid-request",
    );
    expect(problem.details).toMatchObject({
      issues: [
        { path: "body.baseMap.tiles", message: expect.stringMatching(/CORS/) },
        { path: "body.baseMap.darkTiles", message: expect.stringMatching(/CORS/) },
      ],
    });
    for (const host of [
      "https://tiles.example.",
      "http://[::1]:3186",
      "https://[2001:db8::1]",
      "https://[::ffff:127.0.0.1]",
    ]) {
      for (const field of ["tiles", "darkTiles"] as const) {
        const baseMap = { ...map, [field]: `${host}/{z}/{x}/{y}` };
        const refused = await admin.fails(
          settingsRoutes.update,
          { body: { revision, baseMap } },
          "invalid-request",
        );
        expect(refused.details).toMatchObject({ issues: [{ path: `body.baseMap.${field}` }] });
      }
    }
    await page(
      server,
      split,
      "https://other.test:8443 https://novi.test:8443 https://localhost:3186",
    );
    await save({ ...map, crossOrigin: null });
  });

  it("checks the operator's exact HTTP place on every save and public read", async () => {
    const local = { ...map, tiles: "http://127.0.0.1:3186/{z}/{x}/{y}" };
    const { revision } = await save(local);
    await page(server, local, "http://127.0.0.1:3186");
    await page(other, null, "");
    expect(await other.client().ok(settingsRoutes.baseMap, {})).toEqual({ baseMap: null });
    for (const darkTiles of [
      "http://localhost:3186/{z}/{x}/{y}",
      "http://127.0.0.1:3187/{z}/{x}/{y}",
    ]) {
      const refused = await admin.fails(
        settingsRoutes.update,
        { body: { revision, baseMap: { ...map, darkTiles } } },
        "invalid-request",
      );
      expect(refused.details).toMatchObject({ issues: [{ path: "body.baseMap.darkTiles" }] });
    }
    await save(null);
  });

  it("admits no origin from an unreadable stored document", async () => {
    await save(map);
    await server.services.db
      .update(settings)
      .set({ value: { ...map, tiles: "https://example;script-src.evil/{x}/{y}/{z}" } })
      .where(eq(settings.key, "base-map"));
    await page(server, null, "");
    expect(await viewer.ok(settingsRoutes.baseMap, {})).toEqual({ baseMap: null });
    await save(null);
  });
});
