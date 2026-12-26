import {
  metadataRoutes,
  publicLinkRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  uploadRoutes as routes,
  runRoutes,
  visitorRoutes,
} from "@novi/core";
import { beforeAll, expect, it, vi } from "vitest";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import type { TestClient, TestServer } from "./support/server.ts";
import { uploadsServer } from "./support/uploads.ts";

const { ready, save, people } = uploadsServer();
let server: TestServer;
let admin: TestClient;
beforeAll(() => {
  ({ server, admin } = people());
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
});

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
});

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
});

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
});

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
});
