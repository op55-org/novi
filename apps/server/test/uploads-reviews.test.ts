import {
  call,
  col,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  lit,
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
} from "@novi/core";
import { eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import { uploads } from "../src/db/schema.ts";
import { documentOf } from "./support/dashboards.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import type { TestClient, TestServer } from "./support/server.ts";
import { uploadsServer } from "./support/uploads.ts";

const { ready, jobs, save, people } = uploadsServer();
let server: TestServer;
let admin: TestClient;
let colleague: TestClient;
beforeAll(() => {
  ({ server, admin, colleague } = people());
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
});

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
});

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
});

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
});
