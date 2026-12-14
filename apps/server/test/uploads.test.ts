import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import {
  call,
  col,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  lit,
  meRoutes,
  metadataRoutes,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  UPLOAD_PART_BYTES,
  type UploadStatus,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { canUpload } from "../src/access/uploads.ts";
import { dataSources, tables, uploads } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { filePath, tidyUploads } from "../src/uploads/files.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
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
  expect(updated.impact).toMatchObject({ names: [], others: 2, columns: ["price"] });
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
    edge + ",2024-02-29,2026-12-31 23:59:59.999,2027-01-01 14:58:00+00",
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
  const notice = await inspect();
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
    body: { displayName: "Territory" },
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
  const failed = await admin.ok(routes.status, { params: draft });
  expect(failed).toMatchObject({
    stage: "failed",
    impact: { filters: ["Overview · Offices · Region"] },
  });
  const managed = await admin.ok(routes.manage, { params });
  if (!managed) throw Error();
  expect(managed.revision).toBe(1);
  await wire("Area");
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
