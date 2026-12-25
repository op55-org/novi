import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { IncomingMessage, request } from "node:http";
import { join } from "node:path";
import type { ServerType } from "@hono/node-server";
import { uploadedFiles } from "@novi/connectors";
import {
  authRoutes,
  collectionRoutes,
  dashboardRoutes,
  newId,
  publicLinkRoutes,
  ROOT_COLLECTION_ID,
  routeUrl,
  runRoutes,
  settingsRoutes,
  UPLOAD_PART_BYTES,
  uploadRoutes,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { deliveries, subscriptions } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { hashToken } from "../src/platform/tokens.ts";
import { createHttpServer } from "../src/start.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import { documentOf } from "./support/dashboards.ts";
import { receive, wireRequest } from "./support/http-sender.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";

let server: TestServer;
let http: ServerType;
let folder: string;
let port: number;
let admin: TestClient;
let member: TestClient;
let bearer: string;

beforeAll(async () => {
  const scratch = join(import.meta.dirname, "../../../tmp");
  await mkdir(scratch, { recursive: true });
  folder = await mkdtemp(join(scratch, "bodies-"));
  server = await createTestServer({
    engines: [syncedEngine(uploadedFiles())],
    env: { NOVI_SYNC_DIR: folder },
  });
  admin = await server.setupAdmin();
  member = await server.addUser(admin, { name: "Reader", email: "reader@example.org" });
  await turnOnAgents(admin);
  bearer = `Bearer ${(await makeToken(admin, [])).secret}`;
  http = createHttpServer(async (req, env) => {
    const response = await server.app.fetch(req, env);
    // Observe Node before it disposes of unread input. A data listener would itself start a read.
    if (env && "incoming" in env && env.incoming instanceof IncomingMessage) {
      response.headers.set("X-Body-Read", String(env.incoming.readableDidRead));
    }
    return response;
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  port = address.port;
});

afterAll(async () => {
  if (http) await new Promise((resolve) => http.close(resolve));
  await server?.stop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

interface Answer {
  status: number | undefined;
  text: string;
  read: string | undefined;
  connection: string | undefined;
}

/** Unless asked to finish, never send the final chunk. Stop sending only once the whole answer arrives. */
function send(
  route: { method: string; path: string },
  options: {
    client?: TestClient;
    headers?: Record<string, string>;
    length?: number;
    body?: string | Buffer;
    finish?: boolean;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method: route.method,
      path: route.path,
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-type": "application/json",
        connection: "keep-alive",
        ...(options.client?.cookie ? { cookie: options.client.cookie } : {}),
        ...(options.length === undefined
          ? { "transfer-encoding": "chunked" }
          : { "content-length": String(options.length) }),
        ...options.headers,
      },
    });
    req.on("error", reject);
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (piece) => {
        text += piece;
      });
      res.on("error", reject);
      res.on("end", () => {
        const answer = {
          status: res.statusCode,
          text,
          read: res.headers["x-body-read"]?.toString(),
          connection: res.headers.connection,
        };
        if (!options.finish) req.destroy();
        resolve(answer);
      });
    });
    const bytes = Buffer.isBuffer(options.body)
      ? options.body
      : Buffer.from(options.body ?? '{"unfinished":');
    for (let i = 0; i < bytes.length; i += 16384) req.write(bytes.subarray(i, i + 16384));
    if (options.finish) req.end();
  });
}

const mcp = { method: "POST", path: "/mcp" };
const tooLarge = (limit: string) =>
  `The request is too large. Remove some content to fit within ${limit}, then try again.`;
const apiLimit = "4 MiB (4,194,304 bytes)";
const publicLimit = "64 KiB (65,536 bytes)";
const agentLimit = "1 MiB (1,048,576 bytes)";
const formLimit = "4 KiB (4,096 bytes)";
const MiB = 1024 * 1024;

it.each([
  ["signed-in route", collectionRoutes.create, 401],
  ["stream route", runRoutes.adHoc, 401],
  ["agents' endpoint", mcp, 401],
  ["visitor with no link", visitorRoutes.run, 404],
  [
    "one-click unsubscribe with an unknown bearer",
    { method: "POST", path: `/unsubscribe?token=${"x".repeat(43)}` },
    404,
  ],
] as const)("refuses an open body unread on the %s", async (_, route, status) => {
  for (const length of [undefined, 1024]) {
    expect(await send(route, { length })).toMatchObject({
      status,
      read: "false",
      connection: "keep-alive",
    });
  }
});

it("refuses a member's open body unread on an administrator's route", async () => {
  expect(await send(settingsRoutes.update, { client: member })).toMatchObject({
    status: 403,
    read: "false",
    connection: "keep-alive",
  });
});

it("refuses a declared oversize body before waiting for a session or bearer", async () => {
  for (const [route, length, limit] of [
    [runRoutes.adHoc, 4 * MiB + 1, apiLimit],
    [visitorRoutes.values, 64 * 1024 + 1, publicLimit],
    [authRoutes.signIn, 4 * MiB + 1, publicLimit],
    [{ method: "POST", path: "/unsubscribe" }, 4097, formLimit],
  ] as const) {
    const answer = await send(route, { length });
    expect(answer).toMatchObject({ status: 400, read: "false", connection: "keep-alive" });
    expect(JSON.parse(answer.text)).toMatchObject({ error: { message: tooLarge(limit) } });
  }
});

it("reads zero bodies across many open requests without sessions", async () => {
  const body = Buffer.alloc(16384, 32);
  const answers = await Promise.all(
    Array.from({ length: 24 }, () => send(runRoutes.adHoc, { body })),
  );
  expect(answers.every((answer) => answer.status === 401)).toBe(true);
  expect(answers.filter((answer) => answer.read !== "false")).toHaveLength(0);
});

it("accepts exactly 64 KiB in public and refuses the first byte past it", async () => {
  const signIn = JSON.stringify({ email: "admin@example.com", password: "correct horse" });
  const limit = 64 * 1024;
  const body = signIn.padStart(limit);
  expect(await send(authRoutes.signIn, { body, finish: true })).toMatchObject({
    status: 200,
    read: "true",
  });
  const over = await send(authRoutes.signIn, { body: `${"é".repeat(limit / 2)}!` });
  expect(over).toMatchObject({ status: 400, read: "true", connection: "keep-alive" });
  expect(JSON.parse(over.text)).toMatchObject({ error: { message: tooLarge(publicLimit) } });
  expect(await send(authRoutes.signIn, { length: limit + 1 })).toMatchObject({
    status: 400,
    read: "false",
    text: over.text,
  });
});

it("checks the public bound before acting even when the action takes no input", async () => {
  const response = await send(authRoutes.signOut, { client: member, body: Buffer.alloc(65537) });
  expect(response.status).toBe(400);
  expect(JSON.parse(response.text)).toMatchObject({ error: { message: tooLarge(publicLimit) } });
  expect((await member.me()).user.name).toBe("Reader");
});

it("saves a dashboard sent in chunks by a signed-in person", async () => {
  const board = await admin.ok(dashboardRoutes.create, {
    body: { name: "By city", collectionId: ROOT_COLLECTION_ID },
  });
  const name = "Zürich";
  // The stored document has its own, smaller limit. JSON whitespace counts on the wire.
  const json = Buffer.from(JSON.stringify({ ...documentOf(board), name }));
  // Put the first byte of ü at the very end of a chunk.
  const padding = Buffer.alloc(3 * MiB - json.indexOf("ü") - 1, 32);
  const body = Buffer.concat([padding, json]);
  const path = routeUrl(dashboardRoutes.save.path, { id: board.id });
  const response = await send(
    { ...dashboardRoutes.save, path },
    { client: admin, body, finish: true },
  );
  expect(response.status).toBe(200);
  expect(JSON.parse(response.text)).toMatchObject({ name, revision: board.revision + 1 });
});

it("refuses over 4 MiB while reading a signed-in request or immediately at its declaration", async () => {
  const size = 4 * MiB + 1;
  const over = await send(collectionRoutes.create, { client: admin, body: Buffer.alloc(size, 32) });
  expect(over).toMatchObject({ status: 400, read: "true", connection: "keep-alive" });
  expect(JSON.parse(over.text)).toMatchObject({ error: { message: tooLarge(apiLimit) } });
  expect(await send(collectionRoutes.create, { client: admin, length: size })).toMatchObject({
    status: 400,
    read: "false",
    text: over.text,
  });
});

it("answers 413 past 1 MiB for a live agent token or immediately at the declaration", async () => {
  const headers = { authorization: bearer };
  const over = await send(mcp, { headers, body: Buffer.alloc(MiB + 1, 32) });
  expect(over).toMatchObject({
    status: 413,
    text: tooLarge(agentLimit),
    read: "true",
    connection: "keep-alive",
  });
  expect(await send(mcp, { length: MiB + 1 })).toMatchObject({
    status: 413,
    text: tooLarge(agentLimit),
    read: "false",
  });
});

it("bounds a one-click form at 4096 bytes after checking its bearer", async () => {
  const token = "t".repeat(43);
  const userId = (await admin.me()).user.id;
  const subscriptionId = newId();
  // A bearer stops its delivery's subscription only while that subscription still sends to its person.
  await server.services.db.insert(subscriptions).values({
    id: subscriptionId,
    ownerId: userId,
    spec: {
      version: 1,
      channel: "email",
      item: { kind: "question", id: newId() },
      tabId: null,
      parameters: {},
      schedule: { frequency: "hourly", minute: 0 },
      people: [userId],
      groups: [],
      csv: false,
    },
    zone: "UTC",
    settledAt: server.clock.now(),
    nextAt: server.clock.now(),
  });
  await server.services.db.insert(deliveries).values({
    id: newId(),
    jobId: newId(),
    subscriptionId,
    userId,
    tokenHash: hashToken(token),
    startedAt: server.clock.now(),
  });
  const route = { method: "POST", path: `/unsubscribe?token=${token}` };
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const over = await send(route, {
    headers,
    body: "List-Unsubscribe=One-Click&pad=".padEnd(4097, "x"),
  });
  expect(over).toMatchObject({ status: 400, read: "true", connection: "keep-alive" });
  expect(JSON.parse(over.text)).toMatchObject({ error: { message: tooLarge(formLimit) } });
  expect(await send(route, { headers, length: 4097 })).toMatchObject({
    status: 400,
    read: "false",
    text: over.text,
  });
  expect(JSON.stringify(server.logs.lines)).not.toContain(token);
});

it("requires the reserved length, writes a whole part once and acknowledges a repeat unread", async () => {
  const length = UPLOAD_PART_BYTES;
  const { id } = await admin.ok(uploadRoutes.begin, {
    body: { fileName: "rows.csv", size: length },
  });
  const route = { method: "PUT", path: routeUrl(uploadRoutes.part.path, { id, part: 0 }) };
  expect(await send(route)).toMatchObject({ status: 401, read: "false" });
  for (const declared of [undefined, length + 1]) {
    const answer = await send(route, { client: admin, length: declared });
    expect(answer).toMatchObject({ status: 400, read: "false", connection: "keep-alive" });
    expect(JSON.parse(answer.text)).toMatchObject({
      error: { message: `Send this part again with the expected size, at most ${apiLimit}.` },
    });
  }
  const part = { client: admin, length, finish: true };
  const saved = await send(route, { ...part, body: Buffer.alloc(length, 32) });
  expect(saved).toMatchObject({ status: 200, read: "true" });
  expect(JSON.parse(saved.text)).toEqual({ received: length });

  const before = await admin.ok(uploadRoutes.status, { params: { id } });
  expect(before.hashes?.[0]).toBeTruthy();
  const repeat = await send(route, { ...part, body: Buffer.alloc(length, 33) });
  expect(repeat).toMatchObject({ status: 200, read: "false", text: saved.text });
  expect(await admin.ok(uploadRoutes.status, { params: { id } })).toEqual(before);
});

it("counts actual bytes in process even with a smaller declared length", async () => {
  const answer = await server.app.request(authRoutes.signIn.path, {
    method: "POST",
    headers: { origin: ORIGIN, "x-novi-request": "1", "content-length": "1" },
    body: "x".repeat(64 * 1024 + 1),
  });
  expect(answer.status).toBe(400);
  expect(await answer.json()).toMatchObject({ error: { message: tooLarge(publicLimit) } });
});

it("refuses an interrupted read without logging a fault or any body text", async () => {
  const logged = server.logs.lines.length;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("private fragment"));
    },
    pull(controller) {
      controller.error(new Error("interrupted"));
    },
  });
  const response = await server.app.request(
    authRoutes.signIn.path,
    { method: "POST", headers: { origin: ORIGIN, "x-novi-request": "1" }, body, duplex: "half" },
    { incoming: { aborted: true } },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { message: "The request ended before its body arrived." },
  });
  const lines = server.logs.lines.slice(logged);
  expect(lines.filter((line) => line.level === "error")).toEqual([]);
  expect(JSON.stringify(lines)).not.toContain("private fragment");
});

it.each(["after writing", "while writing"] as const)(
  "delivers the whole early answer to a sender reading %s",
  async (read) => {
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "By month", collectionId: ROOT_COLLECTION_ID },
    });
    const save = {
      ...dashboardRoutes.save,
      path: routeUrl(dashboardRoutes.save.path, { id: board.id }),
    };
    const dashboard = Buffer.from(JSON.stringify(documentOf(board)).padStart(3 * MiB));
    await sharing(admin);
    const link = await makeLink(admin, { kind: "dashboard", id: board.id });
    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
    const { id } = await admin.ok(uploadRoutes.begin, {
      body: { fileName: "rows.csv", size: UPLOAD_PART_BYTES },
    });
    const part = { method: "PUT", path: routeUrl(uploadRoutes.part.path, { id, part: 0 }) };
    const bytes = Buffer.alloc(UPLOAD_PART_BYTES, 32);
    const signed = { cookie: admin.cookie };

    // Three together fit even the per-person limit on part receivers.
    async function check(name: string, request: Buffer, expected: string) {
      const replies = [await receive(port, request, read)];
      replies.push(
        ...(await Promise.all(Array.from({ length: 3 }, () => receive(port, request, read)))),
      );
      const counts: Record<string, number> = {};
      for (const reply of replies) counts[reply] = (counts[reply] ?? 0) + 1;
      expect.soft(counts, name).toEqual({ [expected]: 4 });
    }

    await check("declared dashboard", wireRequest(save, dashboard), "401 unauthenticated");
    await check(
      "chunked dashboard",
      wireRequest(save, dashboard, { chunked: true }),
      "401 unauthenticated",
    );
    await check("unsigned part", wireRequest(part, bytes), "401 unauthenticated");
    await check(
      "closed link",
      wireRequest(visitorRoutes.run, Buffer.alloc(65536, 32), { link: link.token }),
      "404 not-found",
    );
    await check("agents", wireRequest(mcp, Buffer.alloc(MiB, 32)), "401 bearer");
    await check(
      "too large",
      wireRequest(save, Buffer.alloc(4 * MiB + 1, 32), signed),
      "400 invalid-request",
    );
    const stored = wireRequest(part, bytes, signed);
    const receipt = `200 received ${bytes.length}`;
    expect(await receive(port, stored, read)).toBe(receipt);
    await check("stored part", stored, receipt);
  },
);
