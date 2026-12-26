import { channel } from "node:diagnostics_channel";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import {
  call,
  col,
  custom,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  lit,
  meRoutes,
  metadataRoutes,
  type NativeQuery,
  newId,
  permissionRoutes,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  UPLOAD_PART_BYTES,
  type UploadStatus,
  visitorRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { canUpload } from "../src/access/uploads.ts";
import { dataSources, tables, uploads } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { filePath, tidyUploads } from "../src/uploads/files.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { rawRequest, runResult } from "./support/sample-world.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";

let server: TestServer;
let admin: TestClient;
let colleague: TestClient;
const folder = await mkdtemp(join(tmpdir(), "novi-file-"));
beforeAll(async () => {
  server = await createTestServer({
    engines: [syncedEngine(uploadedFiles())],
    env: { NOVI_SYNC_DIR: folder },
  });
  admin = await server.setupAdmin();
  colleague = await server.addUser(admin, { email: "clara@example.com", name: "Clara" });
});
afterAll(async () => {
  await server.stop();
  await rm(folder, { recursive: true, force: true });
});
const begin = (size: number, client = admin) =>
  client.ok(routes.begin, { body: { fileName: "rows.csv", size } });
async function send(
  id: string,
  body: string | Uint8Array<ArrayBuffer>,
  index = 0,
  client = admin,
  length: number | null = Buffer.byteLength(body),
) {
  const res = await server.app.request(`/api/v1/uploads/${id}/parts/${index}`, {
    method: "PUT",
    body,
    headers: {
      "X-Novi-Request": "1",
      origin: ORIGIN,
      cookie: client.cookie ?? "",
      "content-type": "application/octet-stream",
      ...(length === null ? {} : { "content-length": String(length) }),
    },
  });
  return { status: res.status, body: await res.json() };
}
async function ready(data: string, target?: NonNullable<UploadStatus["target"]>, client = admin) {
  const { id } = await client.ok(routes.begin, {
    body: { fileName: "rows.csv", size: Buffer.byteLength(data), ...(target ? { target } : {}) },
  });
  expect(await send(id, data, 0, client)).toMatchObject({ status: 200 });
  await client.ok(routes.finish, { params: { id } });
  return id;
}
async function jobs() {
  while (await server.services.jobs.runNext()) {}
  const [source] = await server.services.db.select().from(dataSources);
  expect(source?.lastSyncError).toBeNull();
  expect(source?.syncStatus).toBe("ok");
}
async function save(id: string, name: string) {
  const params = { id };
  const review = await admin.ok(routes.preview, { params, body: {} });
  const body = { name, token: review.token };
  const results = await Promise.all([
    admin.ok(routes.confirm, { params, body }),
    admin.ok(routes.confirm, { params, body }),
  ]);
  expect(results[0]?.id).toBe(results[1]?.id);
  await jobs();
  return admin.ok(routes.status, { params });
}
it("asks the access module before accepting a file and never lets an agent upload", async () => {
  const body = { fileName: "rows.csv", size: 12 };
  for (const [client, status] of [
    [server.client(), 401],
    [colleague, 403],
  ] as const) {
    expect((await client.call(routes.begin, { body })).status).toBe(status);
  }
  const db = server.services.db;
  const user = await loadUserSubject(db, (await admin.ok(meRoutes.get, {})).user.id, null);
  if (!user) throw Error();
  expect(
    await canUpload(db, {
      ...user,
      invocation: {
        client: { id: newId(), kind: "personal", name: null },
        tokenId: newId(),
        tool: null,
        collectionIds: null,
        dataSourceIds: null,
        scopes: new Set(),
      },
    }),
  ).toBe(false);
  await admin.ok(routes.grant, {
    body: { groupId: EVERYONE_GROUP_ID, revision: 0, allowed: true },
  });
  const id = await ready("a\n1", undefined, colleague);
  expect(
    (await admin.call(routes.confirm, { params: { id }, body: { name: "Other", token: newId() } }))
      .status,
  ).toBe(404);
  await colleague.ok(routes.discard, { params: { id } });
});
it("refuses a part that ends short of the size it correctly declared", async () => {
  // In process, HTTP framing cannot catch a short write for the receiver.
  const { id } = await begin(10);
  const params = { id };
  expect((await send(id, "short", 0, admin, 10)).status).toBe(400);
  expect(await admin.ok(routes.status, { params })).toMatchObject({ received: 0, parts: [] });
  await admin.ok(routes.discard, { params });
});
it("counts complete parts once, in any order, with bounded writes and an hour's expiry", async () => {
  const limit = server.services.config.uploads.fileBytes;
  expect(
    (await admin.call(routes.begin, { body: { fileName: "rows.csv", size: limit + 1 } })).status,
  ).toBe(400);
  const full = await begin(limit);
  await admin.ok(routes.discard, { params: { id: full.id } });
  const { id } = await begin(UPLOAD_PART_BYTES + 1);
  const params = { id };
  const config = server.services.config;
  const shared = config.syncDir;
  try {
    config.syncDir = join(folder, "unshared");
    expect((await send(id, "z", 1)).body).toMatchObject({ error: { code: "unavailable" } });
  } finally {
    config.syncDir = shared;
  }
  expect((await send(id, "z", 1, admin, null)).status).toBe(400);
  expect((await send(id, "zz", 1, admin, 1)).status).toBe(400);
  expect((await send(id, "z", 1, colleague)).status).toBe(404);
  expect((await send(id, "z", 1)).body).toEqual({ received: 1 });
  expect((await send(id, "bb", 1)).status).toBe(400);
  expect((await send(id, "b", 1)).body).toEqual({ received: 1 });
  expect((await admin.call(routes.finish, { params })).status).toBe(400);
  expect((await send(id, new Uint8Array(UPLOAD_PART_BYTES + 1))).status).toBe(400);
  expect((await send(id, new Uint8Array(UPLOAD_PART_BYTES))).status).toBe(200);
  const finished = await Promise.all([
    admin.ok(routes.finish, { params }),
    admin.ok(routes.finish, { params }),
  ]);
  expect(finished[0]).toEqual(finished[1]);
  expect((await stat(filePath(server.services, id))).size).toBe(UPLOAD_PART_BYTES + 1);
  await server.services.db
    .update(uploads)
    .set({ expiresAt: new Date(0) })
    .where(eq(uploads.id, id));
  expect(
    (await admin.call(routes.confirm, { params, body: { name: "Expired", token: newId() } }))
      .status,
  ).toBe(404);
  await tidyUploads(server.services);
  await expect(stat(filePath(server.services, id))).rejects.toThrow();
});
it("reserves bytes across senders and releases abandoned files", async () => {
  const limits = server.services.config.uploads;
  const total = limits.totalBytes;
  limits.totalBytes = 15;
  try {
    const a = await begin(11),
      b = await begin(4, colleague);
    expect((await admin.call(routes.begin, { body: { fileName: "x", size: 1 } })).status).toBe(400);
    await admin.ok(routes.discard, { params: { id: a.id } });
    await colleague.ok(routes.discard, { params: { id: b.id } });
  } finally {
    limits.totalBytes = total;
  }
});
it("publishes once, asks through the pipeline and changes only what the person confirmed", async () => {
  const id = await ready(
    "id,price,ticket\n00123,12345678901234567890.1234567890,1234567890123456789\n",
  );
  const params = { id };
  const bad = await admin.ok(routes.preview, { params, body: { columns: [{ type: "date" }] } });
  expect(bad.problems[0]?.count).toBe(1);
  expect(
    (await admin.call(routes.confirm, { params, body: { name: "Invoices", token: bad.token } }))
      .status,
  ).toBe(400);
  const saved = await save(id, "Invoices");
  const source = saved.table?.source ?? "";
  const ask = async () =>
    resultRows(
      await runResult(admin, runRoutes.adHoc, {
        body: {
          query: {
            type: "structured",
            version: 1,
            datasourceId: source,
            source: { type: "table", table: "Invoices", schema: null },
            stages: [{}],
          },
        },
      }),
    );
  expect(await ask()).toEqual([
    { id: "00123", price: "12345678901234567890.1234567890", ticket: "1234567890123456789" },
  ]);
  const [table] = await server.services.db.select().from(tables);
  if (!table) throw Error();
  const ref = { id: table.id, revision: 1 };
  expect(
    (
      await colleague.call(routes.rename, {
        params: { id: ref.id },
        body: { revision: 1, name: "Stolen" },
      })
    ).status,
  ).toBe(404);
  const add = await ready(
    "ticket,price,id\n1234567890123456790,12345678901234567891.1234567890,00456",
    {
      ...ref,
      mode: "append",
    },
  );
  await save(add, "Invoices");
  expect(await ask()).toHaveLength(2);
  const replace = await ready("id,count\n7,1", { ...ref, revision: 2, mode: "replace" });
  await save(replace, "Invoices");
  expect(await ask()).toEqual([{ id: 7, count: 1 }]);
  await admin.ok(routes.rename, {
    params: { id: ref.id },
    body: { name: "Receipts", revision: 3 },
  });
  const info = await admin.ok(routes.manage, { params: { id: ref.id } });
  if (!info) throw Error();
  expect(info.name).toBe("Receipts");
  await admin.ok(routes.remove, {
    params: { id: ref.id },
    body: { revision: 4, impact: info.impact },
  });
  await jobs();
  expect(await admin.ok(routes.manage, { params: { id: ref.id } })).toBeNull();
}, 60000);

it("limits simultaneous reservations and checks the configured width and file format at the routes", async () => {
  for (const [fileName, size] of [
    ["book.xlsx", 3],
    ["book.ods", 3],
    ["book.xls", 3],
    ["line.csv", 1024 ** 3],
  ] as const) {
    expect((await admin.call(routes.begin, { body: { fileName, size } })).status).toBe(400);
  }
  const held = await Promise.all([begin(1), begin(1), begin(1)]);
  expect((await admin.call(routes.begin, { body: { fileName: "x", size: 1 } })).status).toBe(429);
  for (const { id } of held) await admin.ok(routes.discard, { params: { id } });
  const limits = server.services.config.uploads;
  const columns = limits.columns;
  limits.columns = 2;
  try {
    for (const [file, status] of [
      ["a,b\n1,2", 200],
      ["a,b,c\n1,2,3", 400],
    ] as const) {
      const params = { id: await ready(file) };
      expect((await admin.call(routes.preview, { params, body: {} })).status).toBe(status);
      await admin.ok(routes.discard, { params });
    }
  } finally {
    limits.columns = columns;
  }
});
it("counts hidden uses without disclosing them, refuses stale readings, and checks permission again", async () => {
  const groupId = EVERYONE_GROUP_ID;
  const grant = async (allowed: boolean) => {
    const { revision } = await admin.ok(routes.permissions, {});
    await admin.ok(routes.grant, { body: { groupId, allowed, revision } });
  };
  await grant(true);
  const params = { id: await ready("region,price\nSouth,15", undefined, colleague) };
  const read = await colleague.ok(routes.preview, { params, body: {} });
  expect(read.groups).toEqual([]);
  const body = { token: read.token, name: "Markets" };
  await grant(false);
  expect((await colleague.call(routes.confirm, { params, body })).status).toBe(403);
  await grant(true);
  await colleague.ok(routes.confirm, { params, body });
  await jobs();
  expect((await colleague.ok(routes.status, { params })).table).toBeNull();
  const [table] = await server.services.db.select().from(tables).where(eq(tables.name, "Markets"));
  if (!table) throw Error();
  const target = { id: table.id, mode: "replace" as const, revision: 1 };
  const append = {
    id: await ready("region,quantity\nEast,1", { ...target, mode: "append" }, colleague),
  };
  const mismatch = await colleague.ok(routes.preview, { params: append, body: {} });
  expect(mismatch.problem).toContain("price");
  await colleague.ok(routes.discard, { params: append });
  const replace = { id: await ready("region,quantity\nEast,1", target, colleague) };
  const review = () => colleague.ok(routes.preview, { params: replace, body: {} });
  const first = await review();
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: table.datasourceId,
    source: { type: "table", schema: null, table: table.name },
    stages: [{ fields: [{ type: "column", name: "price" }] }],
  };
  const collectionId = ROOT_COLLECTION_ID;
  await admin.ok(questionRoutes.create, { body: { name: "Prices", collectionId, query } });
  await admin.ok(questionRoutes.create, {
    body: {
      name: "Just regions",
      collectionId,
      query: { ...query, stages: [{ fields: [{ type: "column", name: "region" }] }] },
    },
  });
  const board = await admin.ok(dashboardRoutes.create, { body: { name: "Sales", collectionId } });
  await addOwnedQuestion(admin, board.id, { name: "Pricing", query });
  const confirm = (token: string) =>
    colleague.call(routes.confirm, { params: replace, body: { token, name: "Markets" } });
  expect((await confirm(first.token)).status).toBe(409);
  const updated = await review();
  expect(updated.impact).toMatchObject({ names: [], others: 2, columns: ["price", "quantity"] });
  expect((await confirm(first.token)).status).toBe(409);
  const all = await admin.ok(routes.manage, { params: { id: table.id } });
  expect(all?.impact.names.sort()).toEqual(["Just regions", "Prices", "Sales · Pricing"]);
  const name = { id: await ready("x\n1") };
  const token = (await admin.ok(routes.preview, { params: name, body: {} })).token;
  expect(
    (await admin.call(routes.confirm, { params: name, body: { token, name: "mARKets" } })).status,
  ).toBe(409);
  await admin.ok(routes.discard, { params: name });
  expect((await confirm(updated.token)).status).toBe(200);
  await grant(false);
  while (await server.services.jobs.runNext()) {}
  expect((await admin.ok(routes.manage, { params: { id: table.id } }))?.revision).toBe(1);
  expect(await colleague.ok(routes.manage, { params: { id: table.id } })).toBeNull();
}, 60000);

it("preserves calendar outliers as text in answers and downloads and reads valid boundaries exactly", async () => {
  const header = "iso,day,month,local,instant,leap,clock,offset";
  const valid = "2024-02-29,31/01/2026,01/31/2026,2026-01-01 00:00,2026-01-01T00:00Z";
  const edge = "0000-01-01,31/01/26,01/31/26,2026-12-31 24:00,2026-01-01T00:00+15:00";
  const accepted = ",29/02/2024,2026-12-31 23:59:59.999999999,2026-12-31T23:59:00-14:59";
  const id = await ready([header, ...Array(13).fill(valid + accepted), edge + accepted].join("\n"));
  const saved = await save(id, "Calendar");
  if (!saved.table) throw Error("No table");
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: saved.table.source,
    source: { type: "table", table: saved.table.name, schema: null },
    stages: [{}],
  };
  const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
  expect(Object.values(resultRows(result).at(-1) ?? {})).toEqual([
    ...edge.split(","),
    Date.parse("2024-02-29"),
    Date.parse("2026-12-31T23:59:59.999Z"),
    Date.parse("2027-01-01T14:58Z"),
  ]);
  const download = await rawRequest(server, admin, runRoutes.downloadAdHoc, {
    body: { query, format: "csv" },
  });
  expect((await download.text()).trim().split("\r\n").at(-1)).toBe(
    `${edge},2024-02-29,2026-12-31 23:59:59.999,2027-01-01 14:58:00+00`,
  );
}, 60000);

it("returns an unseen reservation after two minutes and gives a received part an hour", async () => {
  const id = (await begin(3)).id;
  const ttl = async () => {
    const [row] = await server.services.db
      .select({ seconds: sql<number>`extract(epoch from (${uploads.expiresAt}-now()))::int` })
      .from(uploads)
      .where(eq(uploads.id, id));
    return row?.seconds ?? 0;
  };
  const initial = await ttl();
  expect((await send(id, "a\n1")).status).toBe(200);
  expect(await ttl()).toBeGreaterThan(3500);
  await admin.ok(routes.discard, { params: { id } });
  expect(initial).toBeLessThanOrEqual(120);
  expect(initial).toBeGreaterThan(0);
});

it("reviews filter-only uses, policies, saved fields and dependents and rechecks both decisions", async () => {
  const saved = await save(await ready("region,qty\nNorth,1\nWest,2"), "Branches");
  const source = saved.table?.source ?? "";
  const match = (await admin.ok(routes.mine, { query: {} })).tables.find(
    (t) => t.name === "Branches",
  );
  if (!match) throw Error("Missing table");
  const params = { id: match.id };
  const target = { ...params, revision: 1, mode: "replace" as const };
  const draft = { id: await ready("district,qty\nEast,3", target) };
  const inspect = () => admin.ok(routes.preview, { params: draft, body: { header: true } });
  const approve = (token: string) =>
    admin.call(routes.confirm, { params: draft, body: { name: "Branches", token } });
  const collectionId = ROOT_COLLECTION_ID;
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: source,
    source: { type: "table", schema: null, table: "Branches" },
    stages: [{ aggregations: [{ name: "total", expr: call("count", []) }] }],
  };
  const count = await admin.ok(questionRoutes.create, {
    body: { name: "Count", collectionId, query },
  });
  const before = await inspect();
  const board = await admin.ok(dashboardRoutes.create, {
    body: { name: "Overview", collectionId },
  });
  const dashboard = { id: board.id };
  const document = documentOf(await admin.ok(dashboardRoutes.get, { params: dashboard }));
  const wire = async (name: string) => {
    const latest = documentOf(await admin.ok(dashboardRoutes.get, { params: dashboard }));
    await admin.ok(dashboardRoutes.save, {
      params: dashboard,
      body: {
        ...latest,
        parameters: [
          { id: "where", name, slug: "region", type: "text", values: { source: "targets" } },
        ],
        cards: [
          {
            kind: "question",
            id: newId(),
            x: 0,
            y: 0,
            w: 6,
            h: 5,
            tabId: document.tabs[0]?.id ?? null,
            questionId: count.id,
            overrides: { title: "Offices" },
            wiring: [
              { parameterId: "where", target: { type: "column", stage: 0, column: col("region") } },
            ],
          },
        ],
      },
    });
  };
  await wire("Region");
  await sharing(admin);
  const link = await makeLink(admin, { kind: "dashboard", id: board.id });
  const notice = await inspect();
  expect(notice.impact.links?.filters).toEqual({ count: 1, references: [link.reference] });
  expect(notice.impact.names).toEqual([]);
  expect(notice.impact.filters).toEqual(["Overview · Offices · Region"]);
  expect((await approve(before.token)).status).toBe(409);
  await wire("Location");
  expect(await approve(notice.token)).toMatchObject({
    status: 409,
    body: { error: { details: { impact: { filters: ["Overview · Offices · Location"] } } } },
  });
  const direct = await admin.ok(questionRoutes.create, {
    body: {
      name: "Regional",
      collectionId,
      query: { ...query, stages: [{ fields: [col("region")] }] },
    },
  });
  await admin.ok(questionRoutes.create, {
    body: {
      name: "Dependent",
      collectionId,
      query: { ...query, source: { type: "question", questionId: direct.id } },
    },
  });
  const table = await admin.ok(metadataRoutes.table, { params });
  const field = table.fields.find((f) => f.name === "region");
  if (!field) throw Error("Missing field");
  await admin.ok(metadataRoutes.updateField, {
    params: { id: field.id },
    body: { expected: field, displayName: "Territory" },
  });
  const permissions = { id: source };
  const { revision } = await admin.ok(permissionRoutes.data, { params: permissions });
  await admin.ok(permissionRoutes.replaceData, {
    params: permissions,
    body: {
      revision,
      grants: [
        {
          datasourceId: source,
          groupId: EVERYONE_GROUP_ID,
          scope: { kind: "table", tableId: params.id },
          level: "query",
          rowPolicy: call("=", [col("region"), lit("North")]),
        },
      ],
    },
  });
  const next = await inspect();
  expect(next.impact.names).toEqual(["Regional", "Dependent"]);
  expect(next.impact.policies).toEqual(["Everyone"]);
  expect(next.impact.metadata).toContain("Branches · Territory");
  const append = { id: await ready("region\nNorth", { ...target, mode: "append" }) };
  const mismatch = await admin.ok(routes.preview, { params: append, body: { header: true } });
  expect(mismatch.impact.columns).toEqual([]);
  expect(mismatch.problem).toContain("qty");
  await admin.ok(routes.discard, { params: append });
  expect((await approve(next.token)).status).toBe(200);
  await wire("Region");
  await server.services.jobs.runDue();
  const digest = vi.spyOn(server.services.secrets, "digest");
  const failed = await admin.ok(routes.status, { params: draft });
  expect(await admin.ok(routes.status, { params: draft })).toEqual(failed);
  expect(digest.mock.calls.filter(([purpose]) => purpose === "upload-impact")).toHaveLength(0);
  digest.mockRestore();
  expect(failed).toMatchObject({
    stage: "failed",
    impact: { filters: ["Overview · Offices · Region"] },
  });
  // Keep the revision and day, but store the unversioned shape of the same failure.
  const db = server.services.db;
  const [receipt] = await db.select().from(uploads).where(eq(uploads.id, draft.id));
  if (!receipt?.plan.impact?.links || !receipt.plan.receiptRevision)
    throw Error("Missing decision");
  const legacy = receipt.plan;
  legacy.receiptRevision = receipt.plan.receiptRevision.replace(/^\d+:/, "");
  if (legacy.impact?.links) {
    delete legacy.impact.links.mayRead;
    delete legacy.impact.links.atRisk;
    delete legacy.impact.links.columns?.used;
  }
  await db.update(uploads).set({ plan: legacy }).where(eq(uploads.id, draft.id));
  const recompute = vi.spyOn(server.services.secrets, "digest");
  try {
    expect((await admin.ok(routes.status, { params: draft })).impact).toEqual(failed.impact);
    expect((await admin.ok(routes.status, { params: draft })).impact).toEqual(failed.impact);
    expect(recompute.mock.calls.filter(([purpose]) => purpose === "upload-impact")).toHaveLength(1);
  } finally {
    recompute.mockRestore();
  }
  const managed = await admin.ok(routes.manage, { params });
  if (!managed) throw Error();
  expect(managed.revision).toBe(1);
  await wire("Area");
  expect((await admin.ok(routes.status, { params: draft })).impact?.filters).toEqual([
    "Overview · Offices · Area",
  ]);
  expect(
    (await admin.call(routes.remove, { params, body: { revision: 1, impact: managed.impact } }))
      .status,
  ).toBe(409);
  const updated = await admin.ok(routes.manage, { params });
  if (!updated) throw Error();
  const remove = await admin.ok(routes.remove, {
    params,
    body: { revision: 1, impact: updated.impact },
  });
  // Same labels and counts, a different saved wire.
  await wire("Area");
  await server.services.jobs.runDue();
  expect((await admin.ok(routes.status, { params: { id: remove.id } })).stage).toBe("failed");
  expect((await admin.ok(routes.manage, { params }))?.revision).toBe(1);
}, 60000);

it.each([false, true])(
  "reads instants across year one in both question languages and downloads (explicit %s)",
  async (explicit) => {
    const name = explicit ? "Explicit dates" : "Detected dates";
    const values = [
      "0001-01-01T00:00+14:59",
      "0001-01-01T00:00+01",
      "0001-01-01T00:00Z",
      "0001-01-01T00:00-01",
      "9999-12-31T23:59-14:59",
    ];
    const days = [
      "0001-12-31 (BC) 09:01:00+00",
      "0001-12-31 (BC) 23:00:00+00",
      "0001-01-01 00:00:00+00",
      "0001-01-01 01:00:00+00",
      "10000-01-01 14:58:00+00",
    ];
    const ms = [
      -62135650740000,
      -62135600400000,
      -62135596800000,
      -62135593200000,
      Date.parse("+010000-01-01T14:58Z"),
    ];
    const labels = values.map((_, i) => `stamp${i}`);
    const params = {
      id: await ready([labels.join(","), ...Array(17).fill(values.join(","))].join("\n")),
    };
    const review = await admin.ok(routes.preview, {
      params,
      body: {
        header: true,
        ...(explicit ? { columns: labels.map(() => ({ type: "instant" as const })) } : {}),
      },
    });
    expect(review.reading.columns.map((c) => c.type)).toEqual(labels.map(() => "instant"));
    await admin.ok(routes.confirm, { params, body: { name, token: review.token } });
    await jobs();
    const { table } = await admin.ok(routes.status, { params });
    if (!table) throw Error("No table");
    for (const query of [
      {
        type: "structured",
        version: 1,
        datasourceId: table.source,
        source: { type: "table", table: table.name, schema: null },
        stages: [{}],
      },
      {
        type: "native",
        version: 1,
        datasourceId: table.source,
        language: "sql",
        text: explicit ? 'SELECT * FROM "Explicit dates"' : 'SELECT * FROM "Detected dates"',
        tags: [],
      },
    ] satisfies Query[]) {
      const result = resultRows(await runResult(admin, runRoutes.adHoc, { body: { query } }));
      expect(result).toHaveLength(17);
      for (const i of [0, 13, 16]) expect(Object.values(result[i] ?? {})).toEqual(ms);
      const download = await rawRequest(server, admin, runRoutes.downloadAdHoc, {
        body: { query, format: "csv" },
      });
      expect((await download.text()).trim().split("\r\n").slice(1)).toEqual(
        Array(17).fill(days.join(",")),
      );
    }
  },
  60000,
);

it("resolves uses before and after each schema change and runs every question and wire", async () => {
  const name = "Locations";
  const { table } = await save(
    await ready("id,region,qty,city\n1,North,2,London\n2,West,3,York"),
    name,
  );
  if (!table) throw Error();
  const owned = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
  if (!owned) throw Error();
  // Another table whose town is looked up in this one's city, by a key an administrator set.
  await save(await ready("office,town\nHQ,London\nDepot,York"), "Offices");
  const offices = (await admin.ok(routes.mine, { query: {} })).tables.find(
    (t) => t.name === "Offices",
  );
  if (!offices) throw Error();
  const town = (await admin.ok(metadataRoutes.table, { params: { id: offices.id } })).fields.find(
    (f) => f.name === "town",
  );
  if (!town) throw Error();
  await admin.ok(metadataRoutes.updateField, {
    params: { id: town.id },
    body: { expected: town, foreignKey: { schema: null, table: name, column: "city" } },
  });
  const collectionId = ROOT_COLLECTION_ID;
  const root: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: table.source,
    source: { type: "table", schema: null, table: name },
    stages: [{}],
  };
  const count = { aggregations: [{ name: "n", expr: call("count", []) }] };
  const query = (...stages: StructuredQuery["stages"]): StructuredQuery => ({ ...root, stages });
  const base = await admin.ok(questionRoutes.create, {
    body: { collectionId, name: "All locations", query: root },
  });
  const on = (questionId: string, ...stages: StructuredQuery["stages"]): StructuredQuery => ({
    ...query(...stages),
    source: { type: "question", questionId },
  });
  const second = await admin.ok(questionRoutes.create, {
    body: { collectionId, name: "One level", query: on(base.id, {}) },
  });
  const custom = { custom: [{ name: "territory", expr: col("id") }] };
  const column = (name: string, stage = 0, join?: string) => ({
    type: "column" as const,
    column: col(name, join ? { join } : undefined),
    stage,
  });
  const lower = {
    fields: [col("id")],
    custom: [{ name: "out", expr: call("lower", [col("region")]) }],
  };
  const written = (text: string): Query => ({
    type: "native",
    version: 1,
    datasourceId: table.source,
    language: "sql",
    text,
    tags: [],
  });
  const uses: {
    label: string;
    query: Query;
    /** The change from which running it fails. */
    fails?: number;
    /** The changes whose preview names it, where that is not the one change it fails from. */
    named?: number[];
    wire?: {
      target: import("@novi/core").ParameterTarget;
      type: "number" | "text";
      value: string | number;
      fails?: number;
    };
  }[] = [
    { label: "Added name", query: query(custom), fails: 1 },
    { label: "Two levels", query: on(second.id, custom), fails: 1 },
    { label: "Unaffected", query: query({ custom: [{ name: "another", expr: col("id") }] }) },
    {
      label: "Wire only",
      query: query(count),
      wire: { target: column("region"), type: "text", value: "North", fails: 2 },
    },
    {
      label: "Numeric wire",
      query: query(count),
      wire: { target: column("qty"), type: "number", value: 2 },
    },
    {
      label: "Join wire",
      query: query({
        ...count,
        joins: [
          {
            alias: "j",
            source: root.source,
            strategy: "left",
            on: call("=", [col("id"), col("id", { join: "j" })]),
          },
        ],
      }),
      wire: { target: column("region", 0, "j"), type: "text", value: "North", fails: 2 },
    },
    {
      label: "Two stages",
      query: query(lower, {}, count),
      fails: 2,
      wire: { target: column("out", 2), type: "text", value: "north", fails: 2 },
    },
    {
      label: "City lower",
      query: query({ custom: [{ name: "label", expr: call("lower", [col("city")]) }] }),
      fails: 2,
    },
    {
      label: "SQL tag",
      query: {
        type: "native",
        version: 1,
        datasourceId: table.source,
        language: "sql",
        text: 'SELECT count(*) AS n FROM "Locations" WHERE {{where_sold}}',
        tags: [
          {
            name: "where_sold",
            type: "text",
            kind: "field-filter",
            required: true,
            field: { schema: null, table: name, column: "region" },
          },
        ],
      },
      // Its text spells the table's name, so every change of columns names it while its field is there.
      named: [1, 2],
      fails: 2,
      wire: { target: { type: "tag", name: "where_sold" }, type: "text", value: "North", fails: 2 },
    },
    // What a SQL question's text needs is not known: one that spells the table's name is named each time.
    {
      label: "SQL by name",
      query: written('SELECT region FROM "Locations"'),
      named: [1, 2, 3],
      fails: 2,
    },
    {
      label: "SQL in lower case",
      query: written("SELECT count(*) AS n FROM locations"),
      named: [1, 2, 3],
    },
    { label: "SQL of another table", query: written('SELECT count(*) AS n FROM "Offices"') },
    {
      // The town is text. Once the city it is looked up in holds numbers, the key joins nothing.
      label: "Through a key",
      query: {
        ...root,
        source: { type: "table", schema: null, table: "Offices" },
        stages: [{ fields: [col("office"), col("qty", { via: ["town"] })] }],
      },
      fails: 2,
    },
  ];
  const saved = [];
  for (const use of uses) {
    const q = await admin.ok(questionRoutes.create, {
      body: { name: use.label, collectionId, query: use.query },
    });
    const run = () =>
      runResult(admin, runRoutes.question, {
        params: { id: q.id },
        body: {
          fresh: true,
          ...(use.query.type === "native" && use.query.tags.length
            ? { parameters: { where_sold: "North" } }
            : {}),
        },
      });
    const b = await admin.ok(dashboardRoutes.create, { body: { collectionId, name: "Board" } });
    const params = { id: b.id };
    const doc = documentOf(await admin.ok(dashboardRoutes.get, { params }));
    const card = newId();
    const wire = use.wire;
    await admin.ok(dashboardRoutes.save, {
      params,
      body: {
        ...doc,
        parameters: wire
          ? [
              {
                id: "f",
                name: "Filter",
                slug: "filter",
                type: wire.type,
                values: { source: "targets" },
              },
            ]
          : [],
        cards: [
          {
            id: card,
            kind: "question",
            questionId: q.id,
            x: 0,
            y: 0,
            w: 6,
            h: 5,
            tabId: doc.tabs[0]?.id ?? null,
            wiring: wire ? [{ parameterId: "f", target: wire.target }] : [],
          },
        ],
      },
    });
    const show = () =>
      runResult(admin, runRoutes.dashboard, {
        params,
        body: { fresh: true, cardIds: [card], parameters: wire ? { f: wire.value } : {} },
      });
    await run();
    await show();
    saved.push({ ...use, run, show });
  }
  for (const [index, data] of [
    "id,region,qty,city,territory\n1,North,2,London,N\n2,West,3,York,W",
    "id,area,qty,city,territory\n1,North,2.00,1,N\n2,West,3.00,2,W",
    "id,area,qty,city,territory,extra\n1,North,2.00,1,N,1\n2,West,3.00,2,W,1",
  ].entries()) {
    const revision = index + 1;
    const params = { id: await ready(data, { id: owned.id, mode: "replace", revision }) };
    const preview = await admin.ok(routes.preview, { params, body: { header: true } });
    expect(preview.impact.names.sort()).toEqual(
      uses
        .flatMap((u) =>
          (u.named ? u.named.includes(revision) : u.fails === revision)
            ? [u.label, `Board · ${u.label}`]
            : [],
        )
        .sort(),
    );
    expect(preview.impact.metadata).toEqual(revision === 2 ? ["Offices · town"] : []);
    expect(preview.impact.filters.sort()).toEqual(
      uses
        .filter((u) => u.wire?.fails === revision)
        .map((u) => `Board · ${u.label} · Filter`)
        .sort(),
    );
    await admin.ok(routes.confirm, { params, body: { token: preview.token, name } });
    await jobs();
    expect((await admin.ok(routes.status, { params })).stage).toBe("done");
    for (const use of saved) {
      if (use.fails && use.fails <= revision)
        await expect(use.run(), use.label).rejects.toThrow("run failed");
      else await use.run();
      if ((use.fails ?? Infinity) <= revision || (use.wire?.fails ?? Infinity) <= revision)
        await expect(use.show(), use.label).rejects.toThrow("run failed");
      else {
        const answer = await use.show();
        if (use.wire) expect(Object.values(resultRows(answer)[0] ?? {}), use.label).toEqual([1]);
      }
    }
  }
  const removal = await admin.ok(routes.manage, { params: { id: owned.id } });
  expect(removal?.impact.names).toEqual(
    expect.arrayContaining(["SQL by name", "SQL in lower case", "Unaffected"]),
  );
  expect(removal?.impact.names).not.toContain("SQL of another table");
}, 120000);

it("checks the sender's row policy for both reviewers, the receipt and the management list", async () => {
  const name = "Restricted";
  const groupId = EVERYONE_GROUP_ID;
  await admin.ok(routes.grant, {
    body: { groupId, allowed: true, revision: (await admin.ok(routes.permissions, {})).revision },
  });
  const params = { id: await ready("region,qty\nNorth,2\nWest,3", undefined, colleague) };
  const review = await colleague.ok(routes.preview, { params, body: {} });
  await colleague.ok(routes.confirm, { params, body: { token: review.token, name } });
  await jobs();
  const mine = async () =>
    (await colleague.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
  const row = await mine();
  if (!row) throw Error();
  const source = (await admin.ok(routes.permissions, {})).source;
  if (!source) throw Error();
  const permissions = { id: source };
  await admin.ok(permissionRoutes.replaceData, {
    params: permissions,
    body: {
      revision: (await admin.ok(permissionRoutes.data, { params: permissions })).revision,
      grants: [
        {
          groupId,
          datasourceId: source,
          level: "query",
          scope: { kind: "table", tableId: row.id },
          rowPolicy: call("=", [col("region"), lit("North")]),
        },
      ],
    },
  });
  const ask = () =>
    runResult(colleague, runRoutes.adHoc, {
      body: {
        query: {
          type: "structured",
          version: 1,
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{}],
        },
      },
    });
  expect(resultRows(await ask())).toHaveLength(1);
  const target = { mode: "replace" as const, id: row.id, revision: 1 };
  const file = "area,qty\nNorth,2\nWest,3";
  const other = { id: await ready(file, target) };
  expect(
    (await admin.ok(routes.preview, { params: other, body: { header: true } })).impact.policies,
  ).toEqual(["Everyone"]);
  await admin.ok(routes.discard, { params: other });
  const draft = { id: await ready(file, target, colleague) };
  const next = await colleague.ok(routes.preview, { params: draft, body: { header: true } });
  expect(next.canQuery).toBe(false);
  expect(next.groups).toEqual([]);
  expect(next.impact).toMatchObject({ others: 1, policies: [] });
  expect(await mine()).toMatchObject({ canQuery: true });
  await colleague.ok(routes.confirm, { params: draft, body: { token: next.token, name } });
  await jobs();
  expect((await colleague.ok(routes.status, { params: draft })).table).toBeNull();
  expect(await mine()).toMatchObject({ canQuery: false });
  await expect(ask()).rejects.toThrow("forbidden");
}, 60000);

it("says a preview's process ended in a file's words, and in the log with its source and nothing of the file", async () => {
  const params = { id: await ready("secret_heading,qty\nprivate_value,2") };
  const requests = channel("novi.engine.request");
  let ended = false;
  const end = (event: unknown) => {
    const { pid, method } = event as { pid: number; method: string };
    if (method !== "sampleFile" || ended) return;
    ended = true;
    process.kill(pid, "SIGKILL");
  };
  const start = server.logs.lines.length;
  requests.subscribe(end);
  try {
    // The words are a file's, not a question's.
    expect(await admin.call(routes.preview, { params, body: { header: true } })).toMatchObject({
      status: 503,
      body: {
        error: {
          code: "unavailable",
          message: expect.stringMatching(/^The file could not be read/),
        },
      },
    });
  } finally {
    requests.unsubscribe(end);
  }
  expect(ended).toBe(true);
  const [source] = await server.services.db.select().from(dataSources);
  const warnings = server.logs.lines.slice(start).filter((line) => line.level === "warn");
  expect(warnings).toMatchObject([
    {
      msg: "An engine process ended while reading an uploaded file.",
      datasourceId: source?.id,
      signal: "SIGKILL",
    },
  ]);
  expect(JSON.stringify(server.logs.lines.slice(start))).not.toMatch(
    /secret_heading|private_value|rows\.csv/,
  );
  const again = await admin.ok(routes.preview, { params, body: { header: true } });
  expect(again.reading.columns.map((c) => c.name)).toEqual(["secret_heading", "qty"]);
});

it("counts possible SQL uses including constructed names and tag defaults, and binds their revisions", async () => {
  const { table } = await save(await ready("region,qty\nSouth,2"), "Parcels");
  if (!table) throw Error("Missing table");
  const row = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === "Parcels");
  if (!row) throw Error("Missing upload");
  const params = { id: await ready("region\nSouth", { id: row.id, revision: 1, mode: "replace" }) };
  const inspect = () => admin.ok(routes.preview, { params, body: { header: true } });
  const before = await inspect();
  const names = ["Pieces", "Concatenate", "Tag"];
  for (const [i, expression] of [
    "'Par' || 'cels'",
    "concat('Par', 'cels')",
    "{{which}}",
  ].entries()) {
    const q = await admin.ok(questionRoutes.create, {
      body: {
        collectionId: ROOT_COLLECTION_ID,
        name: names[i] ?? "",
        query: {
          type: "native",
          version: 1,
          datasourceId: table.source,
          language: "sql",
          text: `select qty from query_table(${expression})`,
          tags: i === 2 ? [{ name: "which", kind: "value", type: "text", default: "Parcels" }] : [],
        },
      },
    });
    expect(
      (await runResult(admin, runRoutes.question, { params: { id: q.id }, body: { fresh: true } }))
        .data,
    ).toEqual([[2]]);
  }
  const savedOnly = await inspect();
  expect.soft(savedOnly.impact.sqlAtRisk).toBe(true);
  expect.soft(savedOnly.impact.links).toBeUndefined();
  const direct = await admin.ok(questionRoutes.create, {
    body: {
      name: "Reads parcels",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: table.source,
        text: 'SELECT * FROM main."PARCELS"',
        tags: [],
      },
    },
  });
  await admin.ok(questionRoutes.create, {
    body: {
      name: "Another table",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: table.source,
        tags: [],
        text: "select 'Parcels' as label from OldParcels -- Parcels",
      },
    },
  });
  names.push("Another table");
  for (const [name, text] of [
    ["Named constant", "select 1 as Parcels"],
    ["Other schema", "select * from other_schema.Parcels"],
  ] as const) {
    await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: table.source,
          tags: [],
          text,
        },
      },
    });
  }
  const review = await inspect();
  expect(review.impact.readers?.names).toEqual(
    expect.arrayContaining(["Named constant", "Other schema"]),
  );
  expect(review.impact.possibleSql?.names).toEqual(expect.arrayContaining(names));
  expect(
    (await admin.call(routes.confirm, { params, body: { token: before.token, name: "Parcels" } }))
      .status,
  ).toBe(409);
  const append = {
    id: await ready("region,qty\nNorth,3", { id: row.id, revision: 1, mode: "append" }),
  };
  const addition = await admin.ok(routes.preview, { params: append, body: { header: true } });
  expect.soft(addition.impact.sqlAtRisk).toBeFalsy();
  expect.soft(addition.impact.readers?.names).toContain("Reads parcels");
  expect.soft(addition.impact.possibleSql?.names).toEqual(expect.arrayContaining(names));
  await admin.ok(questionRoutes.update, {
    params: { id: direct.id },
    body: { revision: direct.revision, name: "Renamed reader" },
  });
  await admin.fails(
    routes.confirm,
    { params: append, body: { token: addition.token, name: "Parcels" } },
    "conflict",
  );
  await admin.ok(routes.discard, { params: append });
  await admin.ok(routes.discard, { params });
}, 60000);

it("treats a SQL identifier alone as a possible audience even when it names the table", async () => {
  const { table } = await save(await ready("id\n1"), "Express");
  if (!table) throw Error("Missing upload");
  const row = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === "Express");
  if (!row) throw Error("Missing table");
  await sharing(admin);
  const { id } = await admin.ok(questionRoutes.create, {
    body: {
      name: "Constant",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: table.source,
        text: "select 4 as Express",
        tags: [],
      },
    },
  });
  const link = await makeLink(admin, { kind: "question", id });
  const params = { id: await ready("id\n2", { id: row.id, revision: 1, mode: "replace" }) };
  const { impact } = await admin.ok(routes.preview, { params, body: { header: true } });
  expect(impact.links?.direct?.references).toContain(link.reference);
  expect.soft(impact.links?.mayRead).toBe(true);
  expect(impact.links?.atRisk?.count).toBe(0);
  await admin.ok(routes.discard, { params });
  await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
}, 60000);

it("warns before an addition stops a join and a union through literal or computed table names", async () => {
  const { table } = await save(await ready("id,region\n1,North"), "Schedules");
  if (!table) throw Error("Missing upload");
  await save(await ready("id\n1"), "Flights");
  const row = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === "Flights");
  if (!row) throw Error("Missing table");
  await sharing(admin);
  const guest = server.client();
  const links = [];
  const visit = async (link: Awaited<ReturnType<typeof makeLink>>) => {
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
    return answer(guest, link, publicationId, publicationId);
  };
  for (const [i, from] of ["Flights", "query_table('Fli'||'ghts')"].entries()) {
    for (const [name, text] of [
      ["Destination", `select region as destination from ${from} join Schedules using (id)`],
      ["Both", `select * from ${from} union all select id from Schedules`],
    ] as const) {
      const { id } = await admin.ok(questionRoutes.create, {
        body: {
          name: `${name} ${i}`,
          collectionId: ROOT_COLLECTION_ID,
          query: {
            type: "native",
            version: 1,
            language: "sql",
            datasourceId: table.source,
            text,
            tags: [],
          },
        },
      });
      const link = await makeLink(admin, { kind: "question", id });
      links.push(link);
      expect(await visit(link)).toMatchObject({ rowCount: name === "Both" ? 2 : 1 });
    }
  }
  for (const mode of ["replace", "append"] as const) {
    const params = { id: await ready("id\n2", { id: row.id, revision: 1, mode }) };
    const { impact } = await admin.ok(routes.preview, { params, body: { header: true } });
    expect(impact.sqlAtRisk).toBeFalsy();
    expect(impact.links?.atRisk?.count).toBe(0);
    await admin.ok(routes.discard, { params });
  }
  const params = {
    id: await ready("id,region\n1,East", { id: row.id, revision: 1, mode: "replace" }),
  };
  const lease = vi.spyOn(server.services.connections, "lease");
  try {
    const { impact } = await admin.ok(routes.preview, { params, body: { header: true } });
    expect(lease).not.toHaveBeenCalled();
    expect.soft(impact.sqlAtRisk).toBe(true);
    expect
      .soft(impact.links?.atRisk?.references)
      .toEqual(expect.arrayContaining(links.map((l) => l.reference)));
    expect.soft(impact.links?.collisions?.count).toBe(0);
    expect(impact.links?.broken.count).toBe(0);
  } finally {
    lease.mockRestore();
  }
  await save(params.id, "Flights");
  for (const link of links) expect(await visit(link)).toBe("This question cannot be shown.");
  await save(await ready("id\n1", { id: row.id, revision: 2, mode: "replace" }), "Flights");
  for (const link of links) {
    expect(await visit(link)).toMatchObject({ rowCount: expect.any(Number) });
    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  }
}, 60000);

it("requires a real table name for SQL review and restricts a visitor's different choice", async () => {
  const { table } = await save(await ready("region,qty\nNorth,95"), "Regions");
  if (!table) throw Error("Missing table");
  await save(await ready("region,qty,internal_note\nEast,8,secret"), "Routes");
  await sharing(admin);
  const { id } = await admin.ok(questionRoutes.create, {
    body: {
      name: "Pick a table",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: table.source,
        text: "select * from query_table({{which}})",
        tags: [{ name: "which", type: "text", kind: "value" }],
      },
    },
  });
  const target = { kind: "question" as const, id };
  const reviewValues = { [id]: { which: "Regions" } };
  await admin.fails(publicLinkRoutes.preview, { body: target }, "invalid-request");
  await admin.fails(
    publicLinkRoutes.preview,
    { body: { ...target, reviewValues: { [id]: { which: "Unknown" } } } },
    "invalid-query",
  );
  const link = await makeLink(admin, target, reviewValues);
  const row = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === "Regions");
  if (!row) throw Error("Missing upload");
  const params = {
    id: await ready("region,qty,private_note\nWest,1,memo", {
      id: row.id,
      revision: 1,
      mode: "replace",
    }),
  };
  const lease = vi.spyOn(server.services.connections, "lease");
  try {
    const preview = await admin.ok(routes.preview, { params, body: { header: true } });
    expect(preview.impact.links?.uncertain.references).toContain(link.reference);
    expect.soft(preview.impact.links?.atRisk?.references).toContain(link.reference);
    const changed = {
      id: await ready("region,qty\nWest,many", { id: row.id, revision: 1, mode: "replace" }),
    };
    const typed = await admin.ok(routes.preview, { params: changed, body: { header: true } });
    expect(typed.impact.links?.atRisk?.references).toContain(link.reference);
    expect(typed.impact.links?.broken.references).not.toContain(link.reference);
    await admin.ok(routes.discard, { params: changed });
    expect(lease).not.toHaveBeenCalled();
  } finally {
    lease.mockRestore();
    await admin.ok(routes.discard, { params });
  }
  const visitor = server.client();
  const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
  expect(
    await answer(visitor, link, publicationId, publicationId, { which: "Routes" }),
  ).toMatchObject({ data: [["East"], [8]] });
}, 60000);

it("names the field each fixed or typed filter reaches and shows the rows that wire selects", async () => {
  const { table } = await save(
    await ready(
      "id,origin,destination,Home City,Home\u00a0City\n1,York,Bath,York,Bath\n2,Bath,York,Bath,York",
    ),
    "Trips",
  );
  if (!table) throw Error("Missing Trips");
  await sharing(admin);
  const { id: questionId } = await admin.ok(questionRoutes.create, {
    body: {
      name: "Trip numbers",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "structured",
        version: 1,
        datasourceId: table.source,
        source: { type: "table", schema: null, table: "Trips" },
        stages: [{ fields: [col("id")] }],
      },
    },
  });
  const { id } = await admin.ok(dashboardRoutes.create, {
    body: { name: "Trips by area", collectionId: ROOT_COLLECTION_ID },
  });
  const params = { id };
  const guest = server.client();
  const cardId = newId();
  for (const values of [
    { source: "list" as const, options: [{ value: "York" }, { value: "Bath" }] },
    { source: "targets" as const },
    undefined,
  ]) {
    // Two headings that differ by a non-breaking blank are told by their places in the table.
    for (const [column, expected, told] of [
      ["origin", 1, "origin"],
      ["destination", 2, "destination"],
      ["Home City", 1, "Home City, 4th"],
      ["Home\u00a0City", 2, "Home\u00a0City, 5th"],
    ] as const) {
      const doc = documentOf(await admin.ok(dashboardRoutes.get, { params }));
      await admin.ok(dashboardRoutes.save, {
        params,
        body: {
          ...doc,
          parameters: [
            { id: "area", slug: "area", name: "Area", type: "text", default: "York", values },
          ],
          cards: [
            {
              kind: "question",
              questionId,
              id: cardId,
              x: 0,
              y: 0,
              w: 8,
              h: 6,
              tabId: null,
              wiring: [
                { parameterId: "area", target: { type: "column", stage: 0, column: col(column) } },
              ],
            },
          ],
        },
      });
      const link = await makeLink(admin, { kind: "dashboard", id });
      expect.soft(link.preview.contents.controls[0]).toMatchObject({
        cards: [{ text: `Trip numbers · ${told}` }],
        fields: values?.source === "targets" ? [{ text: `Trips.${told}` }] : [],
      });
      const page = await guest.ok(visitorRoutes.page, {}, link.options);
      expect(JSON.stringify(page)).not.toMatch(/origin|destination|home/i);
      const result = await answer(guest, link, page.publicationId, cardId);
      if (typeof result === "string") throw Error(result);
      expect(resultRows(result)).toEqual([{ id: expected }]);
    }
  }
}, 120000);

it("sends every calculation of one name, on each link and within one", async () => {
  const { table } = await save(await ready("units,city\n3,York\n4,Bath"), "Pallets");
  const row = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === "Pallets");
  if (!table || !row) throw Error("Missing Pallets");
  await sharing(admin);
  const question = async (name: string, stage: StructuredQuery["stages"][number]) =>
    (
      await admin.ok(questionRoutes.create, {
        body: {
          name,
          collectionId: ROOT_COLLECTION_ID,
          query: {
            type: "structured",
            version: 1,
            datasourceId: table.source,
            source: { type: "table", schema: null, table: "Pallets" },
            stages: [stage],
          },
        },
      })
    ).id;
  const measure = (fn: string) => ({
    aggregations: [{ name: "units", expr: call(fn, [col("units")]) }],
  });
  const sum = await question("Units sent", measure("sum"));
  const count = await question("Pallets sent", measure("count"));
  const plain = await question("Pallets", { fields: [col("units")] });
  const adjusted = (by: number) =>
    question(`Pallets and ${by}`, {
      custom: [{ name: "adjusted", expr: call("+", [col("units"), lit(by)]) }],
      aggregations: [{ name: "units", expr: call("sum", [custom("adjusted")]) }],
    });
  const [one, two] = [await adjusted(1), await adjusted(2)];
  const york = await question("Pallets for York", {
    ...measure("sum"),
    filters: [call("=", [col("city"), lit("York")])],
  });
  const { id: board } = await admin.ok(dashboardRoutes.create, {
    body: { name: "Pallets", collectionId: ROOT_COLLECTION_ID },
  });
  const params = { id: board };
  const doc = documentOf(await admin.ok(dashboardRoutes.get, { params }));
  await admin.ok(dashboardRoutes.save, {
    params,
    body: {
      ...doc,
      cards: [sum, count, plain, one, two, york].map((questionId, i) => ({
        kind: "question" as const,
        questionId,
        id: newId(),
        x: 0,
        y: i * 6,
        w: 8,
        h: 6,
        tabId: null,
      })),
    },
  });
  const links = [
    await makeLink(admin, { kind: "question", id: sum }),
    await makeLink(admin, { kind: "question", id: count }),
    await makeLink(admin, { kind: "question", id: one }),
    await makeLink(admin, { kind: "dashboard", id: board }),
  ];
  const [first, second, third, whole] = links.map((link) => link.reference);
  const file = await ready("pieces,city\n9,Hull", { id: row.id, revision: 1, mode: "replace" });
  const { impact } = await admin.ok(routes.preview, {
    params: { id: file },
    body: { header: true, columns: [{ name: "units" }] },
  });
  expect(impact.links?.columns?.shown).toEqual(["units"]);
  const units = { field: "units", outputs: ["units"] };
  const added = { calculated: true, calculation: "Sum of units" };
  const counted = { calculated: true, calculation: "Count of units", used: true };
  expect(impact.links?.exposures).toEqual([
    { reference: first, ...units, ...added },
    { reference: second, ...units, ...counted },
    { reference: third, ...units, calculated: true, calculation: "Sum of Adjusted" },
    { reference: whole, ...units, calculated: true, calculation: "Sum of units from Pallets" },
    { reference: whole, ...units, ...counted },
    { reference: whole, ...units },
    { reference: whole, ...units, calculated: true, calculation: "Sum of Adjusted (units + 1)" },
    { reference: whole, ...units, calculated: true, calculation: "Sum of Adjusted (units + 2)" },
    {
      reference: whole,
      ...units,
      calculated: true,
      calculation: "Sum of units from Pallets where city is York",
    },
  ]);
  await admin.ok(routes.discard, { params: { id: file } });
  for (const { id } of links)
    await admin.ok(publicLinkRoutes.stop, { params: { id }, body: { linkRevision: 1 } });
}, 120000);

it.each([
  // DuckDB finds a column under any case of A to Z, and under no other case of an accented letter.
  { name: "Crates", first: "qty", second: "QTY", third: "Qty", found: true },
  { name: "Coffrets", first: "coût", second: "COÛT", third: "Coût", found: false },
])(
  "keeps everything that reads $first when a file spells it $second, then $third",
  async ({ name, first, second, third, found }) => {
    const { table } = await save(await ready(`${first},city\n7,York`), name);
    const row = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    if (!table || !row) throw Error(`Missing ${name}`);
    await sharing(admin);
    const create = async (label: string, query: Query) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name: `${name} ${label}`, collectionId: ROOT_COLLECTION_ID, query },
        })
      ).id;
    const built: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: table.source,
      source: { type: "table", schema: null, table: name },
      stages: [{}],
    };
    const native = (text: string, tags: NativeQuery["tags"] = []): NativeQuery => ({
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: table.source,
      text,
      tags,
    });
    const everything = await create("listed", built);
    const total = await create("in all", {
      ...built,
      stages: [{ aggregations: [{ name: "total", expr: call("sum", [col(first)]) }] }],
    });
    const stored = await create("as stored", native(`select * from ${name}`));
    const spelled = await create("by name", native(`select ${first} as amount from ${name}`));
    const filtered = await create(
      "above",
      native(`select city from ${name} where {{amount}}`, [
        {
          name: "amount",
          displayName: "Amount",
          kind: "field-filter",
          type: "number",
          field: { schema: null, table: name, column: first },
        },
      ]),
    );
    const link = await makeLink(admin, { kind: "question", id: everything });
    const byName = await makeLink(admin, { kind: "question", id: spelled });
    const guest = server.client();
    const visit = async (to: typeof link) => {
      const { publicationId } = await guest.ok(visitorRoutes.page, {}, to.options);
      return answer(guest, to, publicationId, publicationId);
    };
    const run = (id: string, parameters = {}) =>
      runResult(admin, runRoutes.question, { params: { id }, body: { parameters } });
    const fields = async () =>
      (await admin.ok(metadataRoutes.table, { params: { id: row.id } })).fields;
    const [quantity] = await fields();
    let revision = 1;
    let rows: readonly (readonly [number, string])[] = [];
    const steps: { mode: "replace" | "append"; was: string; now: string; added: typeof rows }[] = [
      {
        mode: "replace",
        was: first,
        now: second,
        added: [
          [4, "Bath"],
          [9, "Hull"],
        ],
      },
      { mode: "append", was: second, now: second, added: [[3, "Ely"]] },
      { mode: "replace", was: second, now: third, added: [[2, "Leeds"]] },
      { mode: "append", was: third, now: third, added: [[5, "Bath"]] },
    ];
    for (const { mode, was, now, added } of steps) {
      const renamed = was !== now;
      // The third spelling comes with the columns the other way round, which moves neither.
      const line = ([one, two]: readonly [string | number, string]) =>
        (now === third ? [two, one] : [one, two]).join(",");
      const file = await ready([line([now, "city"]), ...added.map(line)].join("\n"), {
        id: row.id,
        revision,
        mode,
      });
      const { impact, problem } = await admin.ok(routes.preview, {
        params: { id: file },
        body: {},
      });
      expect(problem).toBeNull();
      expect(impact.columns).toEqual(renamed ? [`${was} → ${now}`] : []);
      // Only a statement can see the letters change.
      expect(impact.names.sort()).toEqual(
        renamed ? ["above", "as stored", "by name"].map((label) => `${name} ${label}`) : [],
      );
      expect(impact.links).toMatchObject({
        direct: { references: [link.reference, byName.reference] },
        broken: { count: 0 },
        fewer: { count: 0 },
        // Any other link with SQL on this source is at risk as well.
        atRisk: { references: renamed ? expect.arrayContaining([byName.reference]) : [] },
        // A name in SQL is matched whatever its letters' case, so a file that mends it warns too.
        missingSql: { references: renamed && !found ? [byName.reference] : [] },
        columns: {
          shown: [],
          private: [],
          gone: [],
          possible: [],
          possibleGone: renamed && !found ? [was] : [],
        },
      });
      expect((await save(file, name)).stage).toBe("done");
      rows = mode === "replace" ? added : [...rows, ...added];
      const listed = await run(everything);
      expect(listed.columns.map((c) => c.displayName)).toEqual([now, "city"]);
      expect(resultRows(listed)).toEqual(rows.map(([qty, city]) => ({ [first]: qty, city })));
      expect(resultRows(await run(total))).toEqual([
        { total: rows.reduce((sum, [qty]) => sum + qty, 0) },
      ]);
      const visited = await visit(link);
      if (typeof visited === "string") throw Error(visited);
      expect(resultRows(visited)).toEqual(rows.map(([qty, city]) => ({ [first]: qty, city })));
      const raw = await run(stored);
      expect(raw.columns.map((c) => c.reportedName ?? c.name)).toEqual([now, "city"]);
      expect(resultRows(raw)).toEqual(rows.map(([qty, city]) => ({ [now]: qty, city })));
      const [largest] = [...rows].sort(([a], [b]) => b - a);
      expect(resultRows(await run(filtered, { amount: largest?.[0] }))).toEqual([
        { city: largest?.[1] },
      ]);
      // SQL that spells the first name finds the third as well: only a letter of A to Z differs.
      const statement = await visit(byName);
      expect(typeof statement !== "string").toBe(found || now === third);
      expect((await fields())[0]).toMatchObject({
        id: quantity?.id,
        name: first,
        storedAs: now,
        displayName: now,
        position: 0,
      });
      revision++;
    }
    // The letters it began with are the field's own again.
    await save(
      await ready(`${first},city\n1,York`, { id: row.id, revision, mode: "replace" }),
      name,
    );
    const [back] = await fields();
    expect(back).toMatchObject({ id: quantity?.id, name: first, displayName: first });
    expect(back).not.toHaveProperty("storedAs");
    expect(resultRows(await run(everything))).toEqual([{ [first]: 1, city: "York" }]);
    revision++;
    // Another type is still a change to whatever adds it up, in any letters.
    const file = await ready(`${second},city\nmany,Bath`, {
      id: row.id,
      revision,
      mode: "replace",
    });
    const { impact } = await admin.ok(routes.preview, { params: { id: file }, body: {} });
    expect(impact.columns).toEqual([`${first} → ${second}`]);
    expect(impact.names).toEqual(
      expect.arrayContaining([`${name} in all`, `${name} as stored`, `${name} above`]),
    );
    await admin.ok(routes.discard, { params: { id: file } });
    for (const { id } of [link, byName])
      await admin.ok(publicLinkRoutes.stop, { params: { id }, body: { linkRevision: 1 } });
  },
  240000,
);

it("keeps positional SQL working across reordered replacements, appends and a rebuild", async () => {
  const { table } = await save(await ready("qty,city\n7,York"), "Consignments");
  const row = (await admin.ok(routes.mine, { query: {} })).tables.find(
    (t) => t.name === "Consignments",
  );
  if (!table || !row) throw Error("Missing Consignments");
  await sharing(admin);
  const { id } = await admin.ok(questionRoutes.create, {
    body: {
      name: "Total units",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: table.source,
        text: "select sum(units) as total from (select * from Consignments) as stock(units,place)",
        tags: [],
      },
    },
  });
  const link = await makeLink(admin, { kind: "question", id });
  const guest = server.client();
  const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
  const verify = async (total: number) => {
    const result = await answer(guest, link, publicationId, publicationId);
    if (typeof result === "string") throw Error(result);
    expect(String(resultRows(result)[0]?.total)).toBe(String(total));
    const metadata = await admin.ok(metadataRoutes.table, { params: { id: row.id } });
    expect(metadata.fields.map((f) => f.name)).toEqual(["qty", "city"]);
  };
  await verify(7);
  let revision = 1;
  for (const [mode, csv, total] of [
    ["replace", "city,qty\nBath,9", 9],
    ["replace", "city,qty\nYork,4", 4],
    ["append", "qty,city\n3,Leeds", 7],
    ["append", "city,qty\nLondon,5", 12],
    ["replace", "qty,city\n10,Hull", 10],
  ] as const) {
    const file = await ready(csv, { id: row.id, revision, mode });
    const { impact, reading } = await admin.ok(routes.preview, {
      params: { id: file },
      body: { header: true },
    });
    expect(reading.columns.map((c) => c.name)).toEqual(csv.split("\n")[0]?.split(","));
    expect(impact.sqlAtRisk).toBeFalsy();
    expect(impact.links?.atRisk?.count).toBe(0);
    await save(file, "Consignments");
    await verify(total);
    if (revision === 1) {
      await save(await ready("code\n123"), "Other consignments");
      await verify(total);
    }
    revision++;
  }
}, 180000);

it("warns when replacing either end of a whole number key by a decimal", async () => {
  const ids: string[] = [];
  for (const name of ["Payments", "Accounts"]) {
    await save(await ready("code\n9007199254740993\n2"), name);
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    if (!table) throw Error();
    ids.push(table.id);
  }
  const [id] = ids;
  if (!id) throw Error();
  const [code] = (await admin.ok(metadataRoutes.table, { params: { id } })).fields;
  if (!code) throw Error();
  await admin.ok(metadataRoutes.updateField, {
    params: { id: code.id },
    body: { expected: code, foreignKey: { schema: null, table: "Accounts", column: "code" } },
  });
  for (const id of ids) {
    const params = { id: await ready("code\n1.05\n2.02", { id, revision: 1, mode: "replace" }) };
    const preview = await admin.ok(routes.preview, { params, body: { header: true } });
    expect(preview.impact.metadata).toEqual(["Payments · code"]);
    await admin.ok(routes.discard, { params });
  }
}, 30000);
