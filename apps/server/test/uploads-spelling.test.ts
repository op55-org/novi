import {
  call,
  col,
  custom,
  dashboardRoutes,
  lit,
  metadataRoutes,
  type NativeQuery,
  newId,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { beforeAll, expect, it } from "vitest";
import { documentOf } from "./support/dashboards.ts";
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
});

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
});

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
);
