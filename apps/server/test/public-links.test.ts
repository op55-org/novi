import {
  ADMIN_GROUP_ID,
  authRoutes,
  dashboardRoutes as boards,
  CLOSED_LINK,
  call,
  col,
  custom,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  historyRoutes,
  lit,
  publicLinkRoutes as manage,
  newId,
  type Parameter,
  type ParameterTarget,
  type ParameterValue,
  type ParameterValues,
  type PublicPreview,
  permissionRoutes,
  type Query,
  questionRoutes,
  runRoutes,
  visitorRoutes as visit,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { openPublicLink } from "../src/access/public-links.ts";
import { auditEvents, publicLinks, queryExecutions, questions, tables } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { hashToken } from "../src/platform/tokens.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import { changeSource, TEST_KEY } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/** The cards left out, without why. */
const names = (omitted: PublicPreview["omitted"]) => omitted.map(({ why: _, ...card }) => card);

describe("a published copy", () => {
  let w: World;
  beforeAll(async () => {
    w = await buildWorld({ rows: true });
    await sharing(w.admin);
  });
  afterAll(async () => w?.server.stop());

  it("projects only the drawing, runs a card and lists its filter's values without a session", async () => {
    const { server, admin, ids } = w;
    const params = { id: ids.dashboard };
    const board = await admin.ok(boards.get, { params });
    await admin.ok(boards.save, {
      params,
      body: {
        ...documentOf(board),
        parameters: board.parameters.map((p) =>
          p.id === "region" ? { ...p, values: { source: "targets" as const } } : p,
        ),
      },
    });
    const target = { kind: "dashboard" as const, id: ids.dashboard };
    const link = await makeLink(admin, target);
    const { options, token } = link;
    expect(link.reference).toMatch(/^L[0-9A-Z]{7}$/);
    const versions = await admin.ok(historyRoutes.list, { params: target, query: {} });
    expect(versions.entries[0]?.links).toContain(link.reference);
    expect(token).toMatch(/^novi_pub_/);
    expect(link.preview.tables.join(" ")).toMatch(/orders.*salaries.*SQL/);
    const guest = server.client();
    const page = await guest.ok(visit.page, {}, options);
    const { publicationId } = page;
    const cardId = page.cards[0]?.id ?? "";
    expect(page.cards).toHaveLength(4);
    expect(JSON.stringify(page)).not.toMatch(
      /query|questionId|collectionId|select 1|@example|wiring|makerId/i,
    );
    const start = server.logs.lines.length;
    expect(await admin.ok(visit.page, {}, options)).toEqual(page);
    const result = await answer(admin, link, publicationId, cardId, { region: "EMEA" });
    expect(result).toMatchObject({ rowCount: 2 });
    expect(JSON.stringify(result)).not.toMatch(
      /"field":|"databaseType":|readsOn|sealedColumns|@example/,
    );
    expect(await answer(guest, link, publicationId, page.cards[2]?.id ?? "")).toMatchObject({
      rowCount: 1,
    });
    const list = { publicationId, filterId: "region", parameters: {} };
    const values = await admin.ok(visit.values, { body: { ...list, search: "EM" } }, options);
    expect(values.values).toHaveLength(1);
    expect(JSON.stringify(values)).toContain("EMEA");
    // Kept for as long as the link was made to: a visitor's page has no Refresh, and is told no time.
    const kept = { body: { ...list, search: "EM" } };
    expect(await guest.ok(visit.values, kept, options)).toEqual(values);
    expect(
      (await guest.ok(visit.values, { body: { ...list, search: "' OR 1=1 --" } }, options)).values,
    ).toEqual([]);
    const body = { publicationId, cardId, parameters: {} };
    const invalid: (typeof body)[] = [
      { ...body, cardId: newId() },
      { ...body, parameters: { other: "a" } },
      { ...body, parameters: { amount: "oops" } },
      { ...body, query: w.orders() } as typeof body,
    ];
    for (const bad of invalid) {
      await guest.fails(visit.run, { body: bad }, "invalid-request", options);
    }
    await guest.fails(
      visit.values,
      { body: { ...list, filterId: "other" } },
      "invalid-request",
      options,
    );
    expect(
      (await guest.call(visit.run, { body }, { ...options, origin: "https://elsewhere.example" }))
        .status,
    ).toBe(403);
    const preflight = await server.app.request(visit.run.path, {
      method: "OPTIONS",
      headers: { origin: "https://elsewhere.example", "access-control-request-method": "POST" },
    });
    expect(preflight.headers.has("access-control-allow-origin")).toBe(false);
    const maker = (await admin.me()).user;
    expect(JSON.stringify(server.logs.lines.slice(start, -1))).not.toContain(maker.id);
    const other = await makeLink(admin, target);
    await guest.fails(visit.run, { body }, "conflict", other.options);
    const db = server.services.db;
    const [row] = await db.select().from(publicLinks).where(eq(publicLinks.id, link.id));
    expect(row?.digest).toBe(hashToken(token));
    const executions = await db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.publicLinkId, link.id));
    expect(executions.length).toBeGreaterThanOrEqual(3);
    for (const execution of executions) expect(execution.publicationId).toBe(publicationId);
    const listing = await admin.ok(manage.list, { query: target });
    expect(listing.links[1]).toMatchObject({
      changed: false,
      lastUsed: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
    });
    for (const output of [
      row,
      listing,
      page,
      result,
      values,
      executions,
      await db.select().from(auditEvents),
      server.logs.lines,
    ])
      expect(JSON.stringify(output).includes(token)).toBe(false);
  });

  it("names matching choice fields by data source and counts the same field only once", async () => {
    const { admin, server, ids } = w;
    const original = server.fake.tables;
    server.fake.tables = [
      ...original,
      { schema: null, name: "public.orders", columns: [{ name: "region", baseType: "string" }] },
    ];
    const source = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Warehouse",
        engine: "fake",
        settings: { host: "shop", database: "shop", password: "right" },
        access: "view",
      },
    });
    await server.services.jobs.runDue();
    server.fake.tables = original;
    const dotted = await admin.ok(questionRoutes.create, {
      body: {
        name: "Dotted",
        collectionId: ids.shared,
        query: {
          ...w.orders(),
          datasourceId: source.id,
          source: { type: "table", schema: null, table: "public.orders" },
        },
      },
    });
    const more = await admin.ok(questionRoutes.create, {
      body: {
        name: "Stock",
        collectionId: ids.shared,
        query: { ...w.orders(), datasourceId: source.id },
      },
    });
    const { id } = await admin.ok(boards.create, {
      body: { name: "Both", collectionId: ids.shared },
    });
    const params = { id };
    const doc = documentOf(await admin.ok(boards.get, { params }));
    await admin.ok(boards.save, {
      params,
      body: {
        ...doc,
        parameters: [
          { id: "area", slug: "area", type: "text", name: "Area", values: { source: "targets" } },
        ],
        cards: [ids.ordersQuestion, more.id, ids.ordersQuestion, dotted.id].map(
          (questionId, i) => ({
            id: newId(),
            kind: "question" as const,
            questionId,
            overrides: { title: "Stock" },
            tabId: null,
            x: 0,
            y: i * 6,
            w: 8,
            h: 6,
            wiring: [
              {
                parameterId: "area",
                target: { type: "column" as const, stage: 0, column: col("region") },
              },
            ],
          }),
        ),
      },
    });
    const target = { kind: "dashboard" as const, id };
    const link = await makeLink(admin, target);
    const same = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    for (const review of [link.preview, same]) {
      expect
        .soft(review.contents.controls[0]?.fields)
        .toEqual([
          { text: "Shop · public.orders.region" },
          { text: "Warehouse · public.orders.region" },
          { text: '"public.orders".region' },
        ]);
      expect(review.contents.controls[0]?.cards).toEqual(
        [1, 2, 3, 4].map((place) => ({ text: "Stock · Region", place })),
      );
    }
    expect(same.changes).toEqual([]);
    const page = await server.client().ok(visit.page, {}, link.options);
    expect(JSON.stringify(page)).not.toMatch(/Warehouse|public.orders.region/);
  });

  it("tells a filter on one card from the same filter on another, whatever their titles read", async () => {
    const { admin, ids } = w;
    const { id } = await admin.ok(boards.create, {
      body: { name: "Shelves", collectionId: ids.shared },
    });
    const params = { id };
    const cardIds = [newId(), newId(), newId()];
    const review = async (titles: string[], filtered: number) => {
      const doc = documentOf(await admin.ok(boards.get, { params }));
      await admin.ok(boards.save, {
        params,
        body: {
          ...doc,
          parameters: [{ id: "area", name: "Area", slug: "area", type: "text", default: "EMEA" }],
          cards: titles.map((title, i) => ({
            id: cardIds[i] ?? newId(),
            kind: "question" as const,
            questionId: ids.ordersQuestion,
            overrides: { title },
            tabId: null,
            x: 0,
            y: i * 6,
            w: 8,
            h: 6,
            wiring:
              i === filtered
                ? [
                    {
                      parameterId: "area",
                      target: { type: "column" as const, stage: 0, column: col("region") },
                    },
                  ]
                : [],
          })),
        },
      });
      return (await admin.ok(manage.preview, { body: { kind: "dashboard", id } })).contents;
    };
    const titles = ["Stock", "Stock", "Stock (card 1)"];
    const reviews = [await review(titles, 0), await review(titles, 1), await review(titles, 2)];
    expect(new Set(reviews.map((contents) => JSON.stringify(contents))).size).toBe(3);
    expect(reviews.map((contents) => contents.controls[0]?.cards)).toEqual([
      [{ text: "Stock · Region", place: 1 }],
      [{ text: "Stock · Region", place: 2 }],
      [{ text: "Stock (card 1) · Region" }],
    ]);
    const questionId = ids.ordersQuestion;
    for (const { cards } of reviews)
      expect(cards).toEqual([
        { text: "Stock", place: 1, questionId },
        { text: "Stock", place: 2, questionId },
        { text: "Stock (card 1)", questionId },
      ]);
    // A joiner at the end of a title is kept, and shows a reader nothing.
    const joined = ["Stock", "Stock\u200d"];
    expect((await review(joined, 0)).controls[0]?.cards).toEqual([
      { text: "Stock · Region", place: 1 },
    ]);
    expect((await review(joined, 1)).controls[0]?.cards).toEqual([
      { text: "Stock\u200d · Region", place: 2 },
    ]);
    // A card that shares its title with no other needs nothing more.
    expect((await review(["Stock", "Sales", "Returns"], 0)).controls[0]?.cards).toEqual([
      { text: "Stock · Region" },
    ]);
  });

  it("keeps two calculated lists and two paths to the same field apart", async () => {
    const { admin, ids } = w;
    const { id: questionId } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Regions and buyers",
        collectionId: ids.shared,
        query: {
          ...w.orders(),
          stages: [
            {
              joins: [
                {
                  alias: "buyer",
                  source: { type: "table", schema: "public", table: "customers" },
                  strategy: "left",
                  on: call("=", [col("customer_id"), col("id", { join: "buyer" })]),
                },
              ],
              fields: [col("id")],
              custom: [
                ...["lower", "upper"].map((fn) => ({ name: fn, expr: call(fn, [col("region")]) })),
                { name: "constant", expr: call("coalesce", [lit("fixed"), col("region")]) },
              ],
            },
          ],
        },
      },
    });
    const { id } = await admin.ok(boards.create, {
      body: { name: "Kinds of choices", collectionId: ids.shared },
    });
    const params = { id };
    const doc = documentOf(await admin.ok(boards.get, { params }));
    await admin.ok(boards.save, {
      params,
      body: {
        ...doc,
        parameters: [
          { id: "area", name: "Area", slug: "area", type: "text", values: { source: "targets" } },
        ],
        cards: [
          custom("lower"),
          custom("upper"),
          col("name", { via: ["customer_id"] }),
          col("name", { join: "buyer" }),
          custom("lower"),
          custom("constant"),
        ].map((column, i) => ({
          id: newId(),
          kind: "question" as const,
          questionId,
          tabId: null,
          x: 0,
          y: i * 6,
          w: 8,
          h: 6,
          wiring: [{ parameterId: "area", target: { type: "column" as const, stage: 0, column } }],
        })),
      },
    });
    const review = await admin.ok(manage.preview, { body: { kind: "dashboard", id } });
    const area = review.contents.controls[0];
    expect(area?.fields.map((field) => field.text)).toEqual([
      "public.orders.region · Lower (lowercase Region)",
      "public.orders.region · Upper (uppercase Region)",
      "public.customers.name · via customer_id → Name",
      "public.customers.name · buyer → Name",
      'Constant ("fixed", else Region)',
    ]);
    expect(area?.cards).toHaveLength(6);
    expect(area?.cards[1]?.text).toContain("Upper (uppercase Region)");
  });

  it("keeps identically named outputs of two saved SQL questions apart", async () => {
    const { admin, ids } = w;
    const wrappers = [];
    for (const [name, text] of [
      ["Dispatches", "select region from public.orders"],
      ["Deliveries", "select upper(region) as region from public.orders"],
    ] as const) {
      const { id } = await admin.ok(questionRoutes.create, {
        body: { name, collectionId: ids.shared, query: w.native(text) },
      });
      await runResult(admin, runRoutes.question, { params: { id }, body: {} });
      const wrapper = await admin.ok(questionRoutes.create, {
        body: {
          name: `By region · ${name}`,
          collectionId: ids.shared,
          query: { ...w.orders(), source: { type: "question", questionId: id } },
        },
      });
      wrappers.push(wrapper.id);
    }
    const { id } = await admin.ok(boards.create, {
      body: { name: "Places", collectionId: ids.shared },
    });
    const params = { id };
    const doc = documentOf(await admin.ok(boards.get, { params }));
    await admin.ok(boards.save, {
      params,
      body: {
        ...doc,
        parameters: [
          { id: "area", name: "Area", slug: "area", type: "text", values: { source: "targets" } },
        ],
        cards: wrappers.map((questionId, i) => ({
          id: newId(),
          kind: "question" as const,
          questionId,
          tabId: null,
          x: 0,
          y: i * 6,
          w: 8,
          h: 6,
          wiring: [
            {
              parameterId: "area",
              target: { type: "column" as const, stage: 0, column: col("region") },
            },
          ],
        })),
      },
    });
    const review = await admin.ok(manage.preview, { body: { kind: "dashboard", id } });
    expect(review.omitted).toEqual([]);
    expect(review.contents.controls[0]?.fields).toEqual([
      { text: expect.stringMatching(/Dispatches → region/i) },
      { text: expect.stringMatching(/Deliveries → region/i) },
    ]);
  });

  it("reviews every visitor control and refuses changes to its name, kind, default, cards or choices", async () => {
    const { admin, ids } = w;
    const { id } = await admin.ok(boards.create, {
      body: { name: "Regions", collectionId: ids.shared },
    });
    const params = { id };
    const target = { kind: "dashboard" as const, id };
    const box = { tabId: null, x: 0, y: 0, w: 8, h: 6 };
    const doc = documentOf(await admin.ok(boards.get, { params }));
    const wired = {
      id: "where",
      slug: "where",
      type: "text" as const,
      name: "Region",
      default: "EMEA",
      values: { source: "targets" as const },
    };
    const fixed = {
      id: "how",
      slug: "how",
      type: "text" as const,
      name: "Service",
      default: "fast",
      values: {
        source: "list" as const,
        options: [{ label: "Express", value: "fast" }, { value: "slow" }],
      },
    };
    const url = "https://example.org/orders";
    let board = await admin.ok(boards.save, {
      params,
      body: {
        ...doc,
        parameters: [wired, fixed],
        cards: [
          {
            ...box,
            id: newId(),
            kind: "question",
            overrides: { title: "Dispatches" },
            questionId: ids.ordersQuestion,
            wiring: [
              { parameterId: "where", target: { type: "column", stage: 0, column: col("region") } },
            ],
          },
          { ...box, id: newId(), kind: "link", url, x: 8 },
        ],
      },
    });
    const link = await makeLink(admin, target);
    const review = () => admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    const same = await review();
    expect(same.changes).toEqual([]);
    const page = await w.server.client().ok(visit.page, {}, link.options);
    for (const { contents } of [same, link.preview]) {
      expect.soft(contents.cards.map((c) => c.text)).toEqual(["Dispatches", url]);
      expect.soft(contents.controls).toEqual([
        {
          parameter: page.parameters[0],
          cards: [{ text: "Dispatches · Region" }],
          fields: [{ text: "public.orders.region" }],
        },
        { parameter: page.parameters[1], cards: [], fields: [] },
      ]);
    }
    for (const change of [
      "name",
      "required",
      "multiple",
      "default",
      "comparison",
      "options",
      "source",
      "cards",
      "clear",
      "kind",
    ]) {
      const { seal, revision } = await review();
      const next = documentOf(board);
      const region = next.parameters[0],
        service = next.parameters[1],
        card = next.cards[0];
      if (!region || !service || card?.kind !== "question") throw Error("Missing control");
      if (change === "name") region.name = "Area";
      if (change === "required") region.required = true;
      if (change === "multiple") region.multiple = true;
      if (change === "default") region.default = "APAC";
      if (change === "comparison") region.operator = "not-equals";
      if (change === "options")
        service.values = { source: "list", options: [{ value: "fast" }, { value: "overnight" }] };
      if (change === "source") region.values = { source: "list", options: [{ value: "APAC" }] };
      if (change === "cards") card.wiring = [];
      if (change === "clear") Object.assign(region, { default: undefined, values: undefined });
      if (change === "kind") Object.assign(region, { type: "number", operator: undefined });
      board = await admin.ok(boards.save, { params, body: next });
      const stale = await admin.call(manage.publish, {
        params: { id: link.id },
        body: { target, revision, seal, linkRevision: 1 },
      });
      expect(stale.status, change).toBe(409);
    }
  });

  it("tells its visitor nobody's name in the sign-in state, its publisher's included", async () => {
    const { server, admin, ids } = w;
    const link = await makeLink(admin, { kind: "question", id: ids.ordersQuestion });
    const publisher = (await admin.ok(authRoutes.status, {})).me?.user;
    expect(publisher).toEqual((await admin.me()).user);

    const guest = server.client();
    await guest.ok(visit.page, {}, link.options);
    const answered = await guest.call(authRoutes.status, {}, link.options);
    expect(answered).toMatchObject({ status: 200, body: { signedIn: false } });
    expect(answered.body).not.toHaveProperty("me");
    const said = JSON.stringify(answered.body);
    for (const text of [publisher?.id, publisher?.email, publisher?.name]) {
      expect(said).not.toContain(text);
    }
    // Nor may the browser keep what it says of anyone.
    expect(answered.headers.get("cache-control")).toBe("no-store");
  });

  it("holds a visitor to a filter's fixed list, whatever its comparison", async () => {
    const { admin, ids } = w;
    const { id } = await admin.ok(boards.create, {
      body: { name: "Limits", collectionId: ids.shared },
    });
    const params = { id };
    const list = (...options: (string | number)[]) => ({
      source: "list" as const,
      options: options.map((value) => ({ value })),
    });
    const filters: Omit<Parameter, "name" | "slug">[] = [
      { id: "above", type: "number", operator: "greater-than", values: list(10, 50, 100) },
      { id: "range", type: "number", operator: "between", values: list(10, 100) },
      { id: "except", type: "text", operator: "not-equals", multiple: true, values: list("EMEA") },
      { id: "like", type: "text", operator: "contains", values: list("EM") },
      { id: "is", type: "text", values: list("EMEA") },
      { id: "listed", type: "text", values: { source: "targets" } },
      { id: "typed", type: "text" },
    ];
    await admin.ok(boards.save, {
      params,
      body: {
        ...documentOf(await admin.ok(boards.get, { params })),
        parameters: filters.map((filter) => ({ ...filter, name: filter.id, slug: filter.id })),
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: ids.ordersQuestion,
            x: 0,
            y: 0,
            w: 8,
            h: 6,
            wiring: filters.map(({ id, type }) => ({
              parameterId: id,
              target: {
                type: "column" as const,
                stage: 0,
                column: col(type === "number" ? "total" : "region"),
              },
            })),
          },
        ],
      },
    });
    const { options, preview } = await makeLink(admin, { kind: "dashboard", id });
    const guest = w.server.client();
    const page = await guest.ok(visit.page, {}, options);
    // What the review showed the publisher is what a visitor is given.
    expect(page.parameters.map((p) => p.values)).toEqual(filters.map((filter) => filter.values));
    expect(preview.contents.controls.map((control) => control.parameter)).toEqual(page.parameters);

    const cases: [filter: string, value: ParameterValue, taken: boolean][] = [
      ["above", 10, true],
      ["above", "50.0", true],
      ["above", null, true],
      ["above", 11, false],
      ["above", "9.99", false],
      ["above", [10, 50], false],
      ["range", [10, 100], true],
      ["range", [10], true],
      ["range", [10, 99], false],
      ["range", [11, 100], false],
      ["except", ["EMEA"], true],
      ["except", ["EMEA", "APAC"], false],
      ["except", "APAC", false],
      ["like", "EM", true],
      ["like", "E", false],
      ["is", "EMEA", true],
      ["is", "APAC", false],
      ["is", "EMEA ", false],
      ["is", "emea", false],
      // Without a fixed list, any value of its kind.
      ["listed", "APAC", true],
      ["typed", "Nowhere", true],
      ["typed", { type: "absolute", from: null, to: "2026-01-01" }, false],
    ];
    const { publicationId } = page;
    const cardId = page.cards[0]?.id ?? "";
    for (const [filter, value, taken] of cases) {
      const asked = { publicationId, parameters: { [filter]: value } };
      const answers = [
        await guest.call(visit.run, { body: { ...asked, cardId } }, options),
        await guest.call(visit.values, { body: { ...asked, filterId: "listed" } }, options),
      ];
      for (const { status, body } of answers) {
        expect.soft(status, `${filter} ${JSON.stringify(value)}`).toBe(taken ? 200 : 400);
        if (!taken)
          expect.soft(body).toMatchObject({
            error: {
              code: "invalid-request",
              message: "Choose a question and filter values from this page.",
            },
          });
      }
    }
  });

  it("answers the default a publisher approved though the filter's list lacks it, and nothing beside it", async () => {
    const { admin, ids, server } = w;
    const { id } = await admin.ok(boards.create, {
      body: { name: "Approved", collectionId: ids.shared },
    });
    const params = { id };
    const values = { source: "list" as const, options: [{ value: "EMEA" }] };
    const areas = { type: "text" as const, values, required: true };
    await admin.ok(boards.save, {
      params,
      body: {
        ...documentOf(await admin.ok(boards.get, { params })),
        parameters: [
          { ...areas, id: "area", name: "Area", slug: "area", default: "EMEA" },
          {
            ...areas,
            id: "areas",
            name: "Areas",
            slug: "areas",
            multiple: true,
            default: ["EMEA"],
          },
        ],
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: ids.ordersQuestion,
            x: 0,
            y: 0,
            w: 8,
            h: 6,
            wiring: ["area", "areas"].map((parameterId) => ({
              parameterId,
              target: { type: "column" as const, stage: 0, column: col("region") },
            })),
          },
        ],
      },
    });
    const link = await makeLink(admin, { kind: "dashboard", id });
    // A copy approved before a default had to be on its filter's list.
    const [row] = await server.services.db
      .select()
      .from(publicLinks)
      .where(eq(publicLinks.id, link.id));
    const copy = structuredClone(row?.copy);
    const [area, several] = copy?.dashboard?.parameters ?? [];
    if (!copy || !area || !several) throw new Error("Missing copy");
    area.default = "APAC";
    several.default = ["APAC", "AMER"];
    await server.services.db.update(publicLinks).set({ copy }).where(eq(publicLinks.id, link.id));

    const guest = server.client();
    const { publicationId, cards } = await guest.ok(visit.page, {}, link.options);
    const cardId = cards[0]?.id ?? "";
    const opened = await answer(guest, link, publicationId, cardId);
    expect(opened).toMatchObject({ rowCount: expect.any(Number) });
    const cases: [parameters: ParameterValues, taken: boolean][] = [
      [{ area: "APAC" }, true],
      [{ areas: ["APAC", "AMER"] }, true],
      [{ area: "APAC", areas: ["APAC", "AMER"] }, true],
      [{ area: "EMEA", areas: ["EMEA"] }, true],
      [{ area: "AMER" }, false],
      [{ areas: ["APAC"] }, false],
      [{ areas: ["APAC", "EMEA"] }, false],
    ];
    for (const [parameters, taken] of cases) {
      const body = { publicationId, parameters };
      const answers = [
        await guest.call(visit.run, { body: { ...body, cardId } }, link.options),
        await guest.call(visit.values, { body: { ...body, filterId: "area" } }, link.options),
      ];
      expect(
        answers.map(({ status }) => status),
        JSON.stringify(parameters),
      ).toEqual(taken ? [200, 200] : [400, 400]);
    }
    // What the page opens with is what it answers when that is sent.
    expect(
      await answer(guest, link, publicationId, cardId, { area: "APAC", areas: ["APAC", "AMER"] }),
    ).toMatchObject({ rowCount: typeof opened === "string" ? opened : opened.rowCount });
    // A filter that needs a value is not opened by none, nor by a list of blanks.
    for (const area of [null, [""], ["", " "]])
      expect(await answer(guest, link, publicationId, cardId, { area })).toBe(
        "This question cannot be shown.",
      );
  });

  describe("a number filter's saved exclusions", () => {
    /** A dashboard of the orders, whose one filter leaves out what its total is. */
    const exclusions = async (change: Partial<Parameter> = {}) => {
      const { admin, ids } = w;
      const { id } = await admin.ok(boards.create, {
        body: { name: "Exclusions", collectionId: ids.shared },
      });
      const params = { id };
      await admin.ok(boards.save, {
        params,
        body: {
          ...documentOf(await admin.ok(boards.get, { params })),
          parameters: [
            {
              id: "exclude",
              slug: "exclude",
              name: "Exclude",
              type: "number",
              operator: "not-equals",
              multiple: true,
              default: [80, 300],
              ...change,
            },
          ],
          cards: [
            {
              id: newId(),
              tabId: null,
              kind: "question",
              questionId: ids.ordersQuestion,
              x: 0,
              y: 0,
              w: 8,
              h: 6,
              wiring: [
                {
                  parameterId: "exclude",
                  target: { type: "column", stage: 0, column: col("total") },
                },
              ],
            },
          ],
        },
      });
      return { kind: "dashboard" as const, id };
    };

    it("are the ones a new link opens with, and a visitor changes", async () => {
      const target = await exclusions();
      const link = await makeLink(w.admin, target);
      const [control] = link.preview.contents.controls;
      expect(control?.parameter).toMatchObject({ multiple: true, default: [80, 300] });
      const guest = w.server.client();
      const page = await guest.ok(visit.page, {}, link.options);
      expect(page.parameters).toEqual([control?.parameter]);
      const rows = async (parameters: ParameterValues) => {
        const read = await answer(
          guest,
          link,
          page.publicationId,
          page.cards[0]?.id ?? "",
          parameters,
        );
        return typeof read === "string" ? read : read.rowCount;
      };
      expect(await rows({})).toBe(2);
      expect(await rows({ exclude: [80] })).toBe(3);
      expect(await rows({ exclude: [80, 300, "120.5"] })).toBe(1);
      expect(await rows({ exclude: null })).toBe(4);
    });

    it("are refused a link, in words, where the filter's own list does not hold them", async () => {
      const values = { source: "list" as const, options: [{ value: 80 }] };
      const target = await exclusions({ values });
      const error = await w.admin.fails(manage.preview, { body: target }, "invalid-request");
      expect(error.message).toBe(
        "The filter “Exclude” starts with a value it cannot take. Choose another default or clear it, save, then share again.",
      );
      const mended = await exclusions({ values, default: [80] });
      expect((await makeLink(w.admin, mended)).preview.omitted).toEqual([]);
    });
  });

  it("refuses to wire Is to an Is not SQL field filter on save", async () => {
    const { admin, ids } = w;
    const q = await admin.ok(questionRoutes.create, {
      body: {
        name: "Outside region",
        collectionId: ids.shared,
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: ids.source,
          text: "select id from public.orders where {{area}}",
          tags: [
            {
              name: "area",
              kind: "field-filter",
              type: "text",
              operator: "not-equals",
              field: { schema: "public", table: "orders", column: "region" },
            },
          ],
        },
      },
    });
    const { id } = await admin.ok(boards.create, {
      body: { name: "Elsewhere", collectionId: ids.shared },
    });
    const params = { id };
    const doc = documentOf(await admin.ok(boards.get, { params }));
    const save = (operator: "equals" | "not-equals") =>
      admin.call(boards.save, {
        params,
        body: {
          ...doc,
          parameters: [
            { id: "area", name: "Area", slug: "area", type: "text", operator, default: "EMEA" },
          ],
          cards: [
            {
              id: newId(),
              kind: "question",
              questionId: q.id,
              tabId: null,
              x: 0,
              y: 0,
              w: 8,
              h: 6,
              wiring: [{ parameterId: "area", target: { type: "tag", name: "area" } }],
            },
          ],
        },
      });
    expect((await save("equals")).status).toBe(400);
    expect((await save("not-equals")).status).toBe(200);
  });

  it("opens a copy whose SQL compares otherwise than its filter, and refuses only a value", async () => {
    const { admin, ids, server } = w;
    const { id: questionId } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Orders by SQL",
        collectionId: ids.shared,
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: ids.source,
          text: "select id from public.orders where {{region}}",
          tags: [
            {
              name: "region",
              type: "text",
              kind: "field-filter",
              field: { schema: "public", table: "orders", column: "region" },
            },
          ],
        },
      },
    });
    const { id } = await admin.ok(boards.create, {
      body: { name: "By SQL", collectionId: ids.shared },
    });
    const params = { id };
    await admin.ok(boards.save, {
      params,
      body: {
        ...documentOf(await admin.ok(boards.get, { params })),
        parameters: [{ id: "where", slug: "where", type: "text", name: "Region" }],
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId,
            x: 0,
            y: 0,
            w: 8,
            h: 6,
            wiring: [{ parameterId: "where", target: { type: "tag", name: "region" } }],
          },
        ],
      },
    });
    const link = await makeLink(admin, { kind: "dashboard", id });
    // A copy approved before the two had to agree.
    const [row] = await server.services.db
      .select()
      .from(publicLinks)
      .where(eq(publicLinks.id, link.id));
    const copy = structuredClone(row?.copy);
    const filter = copy?.dashboard?.parameters[0];
    if (!copy || !filter) throw new Error("Missing copy");
    filter.operator = "not-equals";
    await server.services.db.update(publicLinks).set({ copy }).where(eq(publicLinks.id, link.id));

    const guest = server.client();
    const page = await guest.ok(visit.page, {}, link.options);
    expect(page.parameters[0]?.operator).toBe("not-equals");
    const read = (parameters: ParameterValues) =>
      answer(guest, link, page.publicationId, page.cards[0]?.id ?? "", parameters);
    expect(await read({})).toMatchObject({ rowCount: 4 });
    expect(await read({ where: null })).toMatchObject({ rowCount: 4 });
    expect(await read({ where: "EMEA" })).toBe("This question cannot be shown.");
  });

  it("says which cards have no answer once a visitor clears a filter, and clearing takes away that condition alone", async () => {
    const { admin, ids, server } = w;
    const where = { name: "area", type: "text" as const, default: "EMEA" };
    const field = { schema: "public", table: "orders", column: "region" };
    const byId = { ...where, kind: "value" as const };
    const statements = [
      ["Left out", "[[ and region = {{area}} ]]", byId],
      ["Needed", "and region = {{area}}", byId],
      ["Compared", "and {{area}}", { ...where, kind: "field-filter" as const, field }],
      [
        "Required",
        "and {{area}}",
        { ...where, kind: "field-filter" as const, field, required: true },
      ],
    ] as const;
    const titled = new Map([["Built", ids.ordersQuestion]]);
    for (const [name, condition, tag] of statements) {
      const query = {
        type: "native" as const,
        version: 1 as const,
        language: "sql",
        datasourceId: ids.source,
        text: `select id from public.orders where total > 0 ${condition}`,
        tags: [tag],
      };
      const { id } = await admin.ok(questionRoutes.create, {
        body: { name, collectionId: ids.shared, query },
      });
      titled.set(name, id);
    }
    const area = { parameterId: "area", target: { type: "tag" as const, name: "area" } };
    const column = (name: string) => ({ type: "column" as const, stage: 0, column: col(name) });
    const { id } = await admin.ok(boards.create, {
      body: {
        name: "Cleared",
        description: null,
        collectionId: ids.shared,
        tabs: [],
        parameters: [
          { id: "area", slug: "area", name: "Area", type: "text", default: "EMEA" },
          {
            id: "over",
            slug: "over",
            name: "Over",
            type: "number",
            operator: "greater-than",
            default: 100,
            required: true,
          },
        ],
        cards: [...titled].map(([title, questionId], i) => ({
          id: newId(),
          tabId: null,
          kind: "question" as const,
          questionId,
          overrides: { title },
          x: 0,
          y: i * 6,
          w: 8,
          h: 6,
          wiring:
            title === "Built"
              ? [
                  { parameterId: "area", target: column("region") },
                  { parameterId: "over", target: column("total") },
                ]
              : [area],
        })),
      },
    });
    const link = await makeLink(admin, { kind: "dashboard", id });
    const [cleared, kept] = link.preview.contents.controls;
    expect(cleared?.cards).toEqual([
      { text: "Built · Region" },
      { text: "Left out · {{area}}" },
      { text: "Needed · {{area}}", needsValue: true },
      { text: "Compared · {{area}}" },
      { text: "Required · {{area}}", needsValue: true },
    ]);
    // A filter that must have a value is never cleared.
    expect(kept?.cards).toEqual([{ text: "Built · Total" }]);

    // Before anything runs, whoever sees the questions is told what each cannot do without by its
    // name, and a visitor by the filter that gives it.
    const { cards } = await admin.ok(boards.get, { params: { id } });
    const told = cards.map(
      (card) => card.kind === "question" && card.question.available && card.question.needs,
    );
    const named = [{ name: "area", label: "Area", hasDefault: true }];
    expect(told).toEqual([undefined, undefined, named, undefined, named]);
    const guest = server.client();
    const page = await guest.ok(visit.page, {}, link.options);
    const byFilter = [{ filters: ["area"], hasDefault: true }];
    expect(page.cards.map((card) => card.kind === "question" && card.needs)).toEqual([
      undefined,
      undefined,
      byFilter,
      undefined,
      byFilter,
    ]);
    const counts = async (parameters: ParameterValues) => {
      const read = [];
      for (const card of page.cards) {
        const result = await answer(guest, link, page.publicationId, card.id, parameters);
        read.push(typeof result === "string" ? "none" : result.rowCount);
      }
      return read;
    };
    // Of the four orders the other filter still keeps two.
    expect(await counts({ area: null })).toEqual([2, 4, "none", 4, "none"]);
    expect(await counts({})).not.toContain("none");
  });

  it("leaves out a card whose filter a later change of its SQL made unfit, and lists it", async () => {
    const { admin, ids, server } = w;
    const query = (tag: { multiple?: true; default: string | string[] }) => ({
      type: "native" as const,
      version: 1 as const,
      language: "sql",
      datasourceId: ids.source,
      text: "select id from public.orders where region in ({{area}})",
      tags: [{ name: "area", type: "text" as const, kind: "value" as const, ...tag }],
    });
    const byArea = await admin.ok(questionRoutes.create, {
      body: {
        name: "By area",
        collectionId: ids.shared,
        query: query({ multiple: true, default: ["EMEA"] }),
      },
    });
    const area = { id: "area", slug: "area", name: "Area", type: "text" as const };
    const card = (questionId: string, y: number, target: ParameterTarget) => ({
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId,
      x: 0,
      y,
      w: 8,
      h: 6,
      wiring: [{ parameterId: area.id, target }],
    });
    const { id } = await admin.ok(boards.create, {
      body: {
        name: "Areas",
        description: null,
        collectionId: ids.shared,
        tabs: [],
        parameters: [{ ...area, multiple: true, default: ["EMEA"] }],
        cards: [
          card(ids.ordersQuestion, 0, { type: "column", stage: 0, column: col("region") }),
          card(byArea.id, 6, { type: "tag", name: "area" }),
        ],
      },
    });
    const target = { kind: "dashboard" as const, id };
    expect((await admin.ok(manage.preview, { body: target })).omitted).toEqual([]);
    await admin.ok(questionRoutes.update, {
      params: { id: byArea.id },
      body: { revision: byArea.revision, query: query({ default: "EMEA" }) },
    });
    const link = await makeLink(admin, target);
    expect(names(link.preview.omitted)).toEqual([{ text: "By area" }]);
    const page = await server.client().ok(visit.page, {}, link.options);
    expect(page.cards).toHaveLength(1);
  });

  it("opens the same address after replacing and then retiring the installation key", async () => {
    const { admin, server, ids } = w;
    const link = await makeLink(admin, { kind: "question", id: ids.ordersQuestion });
    const key = Buffer.alloc(32, 42);
    for (const keys of [[key, TEST_KEY], [key]]) {
      const services = { ...server.services, secrets: createSecretBox(keys) };
      const { subject } = await openPublicLink(services, link.token, null);
      expect(subject.link?.id).toBe(link.id);
    }
  });

  it("shows the same SQL bindings and defaults in publication and readable history", async () => {
    const { admin, viewer, ids } = w;
    const text = "select count(*) from public.orders where {{selection}}";
    const query = (column: string, value: number): Query => ({
      type: "native",
      version: 1,
      datasourceId: ids.source,
      language: "sql",
      text,
      tags: [
        {
          name: "selection",
          displayName: "Selection",
          kind: "field-filter",
          type: "number",
          operator: "greater-than",
          required: true,
          default: value,
          field: { schema: "public", table: "orders", column },
        },
      ],
    });
    const { id } = await admin.ok(questionRoutes.create, {
      body: { name: "Count", collectionId: ids.shared, query: query("id", 1) },
    });
    const target = { kind: "question" as const, id };
    const link = await makeLink(admin, target);
    const first = link.preview.queries[0]?.after;
    expect(first).toContain(text);
    expect(first).toMatch(
      /Selection.*field filter.*public\.orders\.id.*number.*greater than.*required.*default 1/i,
    );
    for (const [revision, value] of [
      [1, 1],
      [2, 0],
    ] as const) {
      await admin.ok(questionRoutes.update, {
        params: { id },
        body: { revision, query: query("customer_id", value) },
      });
      const review = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
      const history = await admin.ok(historyRoutes.list, { params: target });
      const difference = history.entries[0]?.query;
      expect(review.queries[0]).toMatchObject({ ...difference, native: true });
      expect(difference?.before).not.toBe(difference?.after);
      if (revision === 1) expect(difference?.before).toBe(first);
      else expect(difference?.before).toContain("default 1");
      expect(difference?.after).toContain("public.orders.customer_id");
      expect(difference?.after).toContain(`default ${value}`);
      await admin.ok(manage.publish, {
        params: { id: link.id },
        body: { target, revision: review.revision, seal: review.seal, linkRevision: revision },
      });
    }
    await admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: 3, query: w.orders() },
    });
    const hidden = await viewer.ok(historyRoutes.list, { params: target });
    expect(hidden.entries[1]).toMatchObject({ available: false, changes: [], query: null });
    expect(JSON.stringify(hidden)).not.toMatch(/customer_id|selection|default 1/i);
  });

  it("publishes native controls with required values and live field choices, without the statement or location", async () => {
    const { admin, server, ids } = w;
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Regional orders",
        collectionId: ids.shared,
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: ids.source,
          text: "select id from public.orders where {{region}} and total > {{minimum}}",
          tags: [
            {
              name: "region",
              type: "text",
              kind: "field-filter",
              field: { schema: "public", table: "orders", column: "region" },
            },
            { name: "minimum", type: "number", kind: "value" },
          ],
        },
      },
    });
    const link = await makeLink(admin, { kind: "question", id }, { [id]: { minimum: "1" } });
    const guest = server.client();
    const page = await guest.ok(visit.page, {}, link.options);
    expect(link.preview.queries[0]?.after).toMatch(/minimum.*value.*number.*required/i);
    expect(JSON.stringify(page)).not.toMatch(/public.orders|select id|field-filter/);
    expect(JSON.stringify(page)).not.toContain(id);
    expect(link.preview.contents.controls).toEqual([
      {
        parameter: page.parameters[0],
        cards: [{ text: "Regional orders · {{region}}" }],
        fields: [{ text: "public.orders.region" }],
      },
      {
        parameter: page.parameters[1],
        cards: [{ text: "Regional orders · {{minimum}}" }],
        fields: [],
      },
    ]);
    expect(page.parameters).toMatchObject([
      { id: "region", values: { source: "targets" } },
      { id: "minimum", required: true },
    ]);
    const choices = await guest.ok(
      visit.values,
      {
        body: {
          publicationId: page.publicationId,
          filterId: "region",
          parameters: {},
          search: "EM",
        },
      },
      link.options,
    );
    expect(choices.values).toEqual([{ value: "EMEA" }]);
    expect(
      await answer(guest, link, page.publicationId, page.cards[0]?.id ?? "", {
        region: "EMEA",
        minimum: "100",
      }),
    ).toMatchObject({ rowCount: 1 });
  });

  it("retains a maker's row policy while narrowing every collection and unlisted table", async () => {
    const { server, ids, admin } = w;
    const link = await makeLink(admin, { kind: "question", id: ids.ordersQuestion });
    const { subject } = await openPublicLink(server.services, link.token, null);
    const seller = await loadUserSubject(server.services.db, ids.seller, null);
    if (!seller || !subject.link) throw new Error("No maker");
    // Sales must be the only grant on orders. A second, unrestricted one would allow all rows.
    const params = { id: ids.source };
    const rights = await admin.ok(permissionRoutes.data, { params });
    await admin.ok(permissionRoutes.replaceData, {
      params,
      body: {
        revision: rights.revision,
        grants: [
          ...rights.grants,
          {
            datasourceId: ids.source,
            groupId: EVERYONE_GROUP_ID,
            level: "none",
            scope: { kind: "table", tableId: ids.orders },
          },
        ],
      },
    });
    expect((await admin.ok(manage.list, { query: link.preview.target })).links[0]?.changed).toBe(
      false,
    );
    const checker = accessFor(server.services, { ...seller, link: subject.link });
    const orders = { schema: "public", tableId: ids.orders };
    const access = await checker.tableAccess(ids.source, orders);
    expect(access.level).toBe("view");
    expect(access.rows).toHaveLength(1);
    expect(access.rows).toEqual(
      (await accessFor(server.services, seller).tableAccess(ids.source, orders)).rows,
    );
    expect(
      (await checker.tableAccess(ids.source, { schema: "public", tableId: ids.customers })).level,
    ).toBe("none");
    expect(await checker.collectionLevel(ids.shared)).toBe("none");
  });

  // Every advertised change must have something for the publisher to review.
  const changed = async (link: Awaited<ReturnType<typeof makeLink>>) => {
    const { target, omitted, tables } = link.preview;
    const list = await w.admin.ok(manage.list, { query: target });
    const row = list.links.find((each) => each.id === link.id);
    if (!row) throw new Error("The link is missing.");
    if (row.changed) {
      const review = await w.admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
      expect({
        changes: review.changes,
        queries: review.queries,
        omitted: review.omitted,
        tables: review.tables,
      }).not.toEqual({ changes: [], queries: [], omitted, tables });
    }
    return row.changed;
  };

  it("binds a confirmation to its publisher, item and reviewed address", async () => {
    const { admin, server, ids } = w;
    const other = await server.addUser(admin, {
      email: "publisher@example.org",
      name: "Other publisher",
      groupIds: [ADMIN_GROUP_ID],
    });
    const create = async () => ({
      kind: "dashboard" as const,
      id: (await admin.ok(boards.create, { body: { name: "Orders", collectionId: ids.shared } }))
        .id,
    });
    const target = await create();
    const another = await create();
    const link = await makeLink(admin, target);
    const body = { ...target, linkId: link.id };
    const review = await admin.ok(manage.preview, { body });
    expect((await other.ok(manage.preview, { body })).seal).not.toBe(review.seal);
    const publish = (id: string) => ({
      params: { id },
      body: { target, revision: review.revision, seal: review.seal, linkRevision: 1 },
    });
    await other.fails(manage.publish, publish(link.id), "conflict");
    await admin.fails(
      manage.make,
      {
        body: {
          target: another,
          revision: link.preview.revision,
          seal: link.preview.seal,
          label: "Website",
          ends: null,
          lifetime: 60,
        },
      },
      "conflict",
    );
    // A review is of one reading of its address: once the address is replaced,
    // the same review is refused at the address's new revision too.
    const again = await makeLink(admin, another);
    const read = await admin.ok(manage.preview, { body: { ...another, linkId: again.id } });
    const confirm = (linkRevision: number) => ({
      params: { id: again.id },
      body: { target: another, revision: read.revision, seal: read.seal, linkRevision },
    });
    await admin.ok(manage.publish, confirm(1));
    await admin.fails(manage.publish, confirm(2), "conflict");
    await admin.fails(manage.publish, confirm(1), "conflict");
    await admin.ok(manage.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
    const replacement = await makeLink(admin, target);
    await admin.fails(manage.publish, publish(replacement.id), "conflict");
    await admin.fails(manage.publish, publish(link.id), "conflict");
  });

  it("reports the removal of an omitted card even when both copies have zero cards", async () => {
    const { admin, ids } = w;
    const question = await admin.ok(questionRoutes.create, {
      body: { name: "Unavailable", collectionId: ids.shared, query: w.orders() },
    });
    const board = await admin.ok(boards.create, {
      body: { name: "Counts", collectionId: ids.shared },
    });
    const params = { id: board.id };
    const body = documentOf(await admin.ok(boards.get, { params }));
    body.cards.push({
      kind: "question",
      questionId: question.id,
      id: newId(),
      tabId: null,
      x: 0,
      y: 0,
      w: 4,
      h: 3,
    });
    const saved = await admin.ok(boards.save, { params, body });
    const target = { kind: "dashboard" as const, ...params };
    const full = await makeLink(admin, target);
    await admin.ok(questionRoutes.trash, {
      params: { id: question.id },
      body: { revision: question.revision },
    });
    expect(await changed(full)).toBe(true);
    const partial = await makeLink(admin, target);
    const read = () => admin.ok(manage.preview, { body: { ...target, linkId: partial.id } });
    const review = await read();
    expect(review).toMatchObject({ cards: 0, omitted: [{ text: "Unavailable" }] });
    await admin.ok(boards.save, { params, body: { ...documentOf(saved), cards: [] } });
    expect(await changed(partial)).toBe(true);
    expect(await read()).toMatchObject({
      cards: 0,
      omitted: [],
      changes: ["Changed which cards are left out"],
    });
    await admin.fails(
      manage.publish,
      {
        params: { id: partial.id },
        body: {
          target,
          revision: review.revision,
          seal: review.seal,
          linkRevision: 1,
        },
      },
      "conflict",
    );
  });

  it("says which of two cards of one title is left out", async () => {
    const { admin, ids } = w;
    const gone = await admin.ok(questionRoutes.create, {
      body: { name: "Retired stock", collectionId: ids.shared, query: w.orders() },
    });
    const { id } = await admin.ok(boards.create, {
      body: { name: "Depots", collectionId: ids.shared },
    });
    const params = { id };
    const doc = documentOf(await admin.ok(boards.get, { params }));
    const [first, second] = [newId(), newId()];
    // The second tab's card is stored first: a place counts one tab after another.
    await admin.ok(boards.save, {
      params,
      body: {
        ...doc,
        tabs: [
          { id: first, name: "North" },
          { id: second, name: "South" },
        ],
        cards: [
          { questionId: ids.ordersQuestion, tabId: second, y: 0 },
          { questionId: gone.id, tabId: first, y: 5 },
        ].map((card) => ({
          ...card,
          id: newId(),
          kind: "question" as const,
          overrides: { title: "Stock" },
          x: 0,
          w: 8,
          h: 6,
        })),
      },
    });
    await admin.ok(questionRoutes.trash, {
      params: { id: gone.id },
      body: { revision: gone.revision },
    });
    const review = await admin.ok(manage.preview, { body: { kind: "dashboard", id } });
    expect(names(review.omitted)).toEqual([{ text: "Stock", place: 1 }]);
    expect(review.contents.cards).toEqual([
      { text: "Stock", place: 2, questionId: ids.ordersQuestion },
    ]);
  });

  it("keeps a publication and its pending review current when a run remembers SQL columns", async () => {
    const { admin, ids } = w;
    const { id } = await admin.ok(questionRoutes.create, {
      body: { name: "Orders counted", collectionId: ids.shared, query: w.native("select 1 as n") },
    });
    const params = { id };
    const target = { kind: "question" as const, id };
    const read = () => admin.ok(questionRoutes.get, { params });
    const run = () => runResult(admin, runRoutes.question, { params, body: {} });
    await run();
    const original = await read();
    expect(original.resultColumns.map((c) => c.name)).toEqual(["n"]);
    await admin.ok(questionRoutes.update, {
      params,
      body: {
        revision: original.revision,
        query: w.native("select count(*) as orders from public.orders"),
      },
    });
    expect((await read()).resultColumns).toEqual([]);
    const link = await makeLink(admin, target);
    const review = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    await run();
    const current = await read();
    expect(current.resultColumns.map((c) => c.name)).toEqual(["orders"]);
    expect(current.revision).toBe(review.revision);
    expect.soft((await admin.ok(manage.list, { query: target })).links[0]?.changed).toBe(false);
    await admin.ok(manage.publish, {
      params: { id: link.id },
      body: { target, revision: review.revision, seal: review.seal, linkRevision: 1 },
    });
    expect(await changed(link)).toBe(false);
    const { copy } = await openPublicLink(w.server.services, link.token, null);
    expect(copy.questions[0]?.snapshot.resultColumns).toEqual(current.resultColumns);
  });

  it("reads the current source name without invalidating the publication or its review", async () => {
    const { admin, ids } = w;
    const target = { kind: "dashboard" as const, id: ids.dashboard };
    const link = await makeLink(admin, target);
    const original = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    try {
      await changeSource(admin, ids.source, { name: "Market" });
      const review = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
      expect(review.tables.join(" ")).toMatch(/Market.*orders.*Market.*SQL/);
      expect(review.tables.join(" ")).not.toContain("Shop");
      expect(review.queries).toEqual([]);
      expect(review.changes).toEqual([]);
      expect(await changed(link)).toBe(false);
      expect(review.seal).toBe(original.seal);
    } finally {
      await changeSource(admin, ids.source, { name: "Shop" });
    }
  });

  it("ignores a reverted edit even when the saved revision advanced", async () => {
    const { admin, ids } = w;
    const { id, revision } = await admin.ok(questionRoutes.create, {
      body: { name: "By region", collectionId: ids.shared, query: w.orders() },
    });
    const target = { kind: "question" as const, id };
    const link = await makeLink(admin, target);
    const original = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    const edited = await admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision, description: "Grouped sales" },
    });
    expect(await changed(link)).toBe(true);
    await admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: edited.revision, description: null },
    });
    expect(await changed(link)).toBe(false);
    await admin.ok(manage.publish, {
      params: { id: link.id },
      body: { target, revision, seal: original.seal, linkRevision: 1 },
    });
  });

  it("compares the queries in the sealed copy, including sources of a standalone question", async () => {
    const { admin, ids } = w;
    const create = (name: string, query: Query) =>
      admin.ok(questionRoutes.create, { body: { name, collectionId: ids.shared, query } });
    const base = await create("Base", w.orders());
    const outer = await create("Outer", {
      ...w.orders(),
      source: { type: "question", questionId: base.id },
    });
    const target = { kind: "question" as const, id: outer.id };
    const link = await makeLink(admin, target);
    const read = () => admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    expect(link.preview.queries).toHaveLength(2);
    expect(link.preview.queries).toContainEqual(
      expect.objectContaining({
        id: base.id,
        before: null,
        after: expect.stringMatching(/orders/i),
      }),
    );
    expect((await read()).queries).toEqual([]);
    await admin.ok(questionRoutes.update, {
      params: { id: base.id },
      body: { query: w.table("customers"), revision: base.revision },
    });
    expect(await changed(link)).toBe(true);
    const review = await read();
    expect(review.queries).toEqual([
      {
        id: base.id,
        name: "Base",
        native: false,
        before: expect.stringMatching(/orders/i),
        after: expect.stringMatching(/customers/i),
      },
    ]);
    expect(review.link).toMatchObject({ id: link.id, revision: 1, lifetime: 60, ends: null });
    await admin.ok(manage.publish, {
      params: { id: link.id },
      body: { target, revision: review.revision, seal: review.seal, linkRevision: 1 },
    });
    expect(await read()).toMatchObject({ link: { revision: 2 }, queries: [] });
    expect((await admin.ok(manage.list, { query: target })).links[0]?.changed).toBe(false);
  });

  it("shows SQL before and after, and every query newly added to the public dashboard", async () => {
    const { admin, ids } = w;
    const target = { kind: "dashboard" as const, id: ids.dashboard };
    const params = { id: ids.nativeQuestion };
    const original = await admin.ok(questionRoutes.get, { params });
    const link = await makeLink(admin, target);
    await admin.ok(questionRoutes.update, {
      params,
      body: { query: w.native("select 2"), revision: original.revision },
    });
    const read = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    expect(await changed(link)).toBe(true);
    expect(link.preview.queries).toContainEqual({
      id: params.id,
      name: "Raw SQL",
      before: null,
      after: "select 1",
      native: true,
    });
    expect(read.queries).toEqual([
      { id: params.id, name: "Raw SQL", before: "select 1", after: "select 2", native: true },
    ]);
  });

  it("compares each address with what would be included now, even at the same dashboard revision", async () => {
    const { admin, ids, server } = w;
    const target = { kind: "dashboard" as const, id: ids.dashboard };
    const params = { id: ids.ordersQuestion };
    const full = await makeLink(admin, target);
    const revision = (await admin.ok(questionRoutes.get, { params })).revision;
    const trash = await admin.ok(questionRoutes.trash, { params, body: { revision } });
    const reduced = await makeLink(admin, target);
    expect(await changed(full)).toBe(true);
    expect(await changed(reduced)).toBe(false);
    await admin.ok(questionRoutes.restore, { params, body: { revision: trash.revision } });
    const review = await admin.ok(manage.preview, { body: { ...target, linkId: reduced.id } });
    expect(review.revision).toBe(full.preview.revision);
    expect(review.changes.join(" ")).toContain("Added 1 card");
    expect(await changed(reduced)).toBe(true);
    expect(review.queries).toMatchObject([{ id: params.id, before: null, native: false }]);
    const restored = await makeLink(admin, target);
    expect(await changed(restored)).toBe(false);
    const table = eq(tables.id, ids.orders);
    await server.services.db.update(tables).set({ active: false }).where(table);
    try {
      expect(await changed(restored)).toBe(true);
      expect(
        (await admin.ok(manage.preview, { body: { ...target, linkId: restored.id } })).omitted,
      ).toHaveLength(1);
    } finally {
      await server.services.db.update(tables).set({ active: true }).where(table);
    }
    expect(await changed(restored)).toBe(false);
  });

  it("freezes owned and nested questions, filters and layout, including across a stale confirmation", async () => {
    const { admin, analyst, server, ids } = w;
    const board = await admin.ok(boards.create, {
      body: { name: "Sales", collectionId: ids.shared },
    });
    const params = { id: board.id };
    const target = { kind: "dashboard" as const, ...params };
    const source = await admin.ok(questionRoutes.create, {
      body: { name: "Saved orders", collectionId: ids.shared, query: w.orders() },
    });
    const owned = await addOwnedQuestion(admin, board.id, {
      name: "Orders",
      query: { ...w.orders(), source: { type: "question", questionId: source.id } },
    });
    const document = documentOf(owned.dashboard);
    await admin.ok(boards.save, {
      params,
      body: { ...document, parameters: [{ id: "zone", name: "Zone", slug: "zone", type: "text" }] },
    });
    const link = await makeLink(admin, target);
    const guest = server.client();
    const page = () => guest.ok(visit.page, {}, link.options);
    const original = await page();
    expect(original.parameters).toHaveLength(1);
    const before = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    const publish = (review: typeof before) => ({
      params: { id: link.id },
      body: { target, revision: review.revision, seal: review.seal, linkRevision: 1 },
    });
    const q = await analyst.ok(questionRoutes.get, { params: { id: source.id } });
    await analyst.ok(questionRoutes.update, {
      params: { id: q.id },
      body: { revision: q.revision, query: w.table("customers"), name: "Customers" },
    });
    expect(await changed(link)).toBe(true);
    await admin.fails(manage.publish, publish(before), "conflict");
    // An editor who can show a saved salary question cannot compose a query on salaries.
    const rights = await admin.ok(permissionRoutes.data, { params: { id: ids.source } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: ids.source },
      body: {
        revision: rights.revision,
        grants: [
          ...rights.grants,
          {
            datasourceId: ids.source,
            groupId: ids.analysts,
            level: "view",
            scope: { kind: "schema", schema: "hr" },
          },
        ],
      },
    });
    await analyst.fails(
      questionRoutes.create,
      { body: { name: "Salaries", collectionId: ids.shared, query: w.table("salaries") } },
      "forbidden",
    );
    const read = await analyst.ok(boards.get, { params });
    await analyst.ok(boards.save, {
      params,
      body: {
        ...documentOf(read),
        name: "People",
        parameters: [],
        cards: [
          ...documentOf(read).cards,
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: ids.salariesQuestion,
            x: 0,
            y: 10,
            w: 6,
            h: 4,
          },
        ],
      },
    });
    expect(await page()).toEqual(original);
    expect(await answer(guest, link, original.publicationId, owned.cardId)).toMatchObject({
      rowCount: 4,
    });
    await admin.fails(manage.publish, publish(before), "conflict");
    const review = await admin.ok(manage.preview, { body: { ...target, linkId: link.id } });
    expect(JSON.stringify(review.changes)).toContain("People");
    expect(review.queries).toContainEqual(
      expect.objectContaining({
        id: source.id,
        before: expect.stringMatching(/orders/i),
        after: expect.stringMatching(/customers/i),
      }),
    );
    expect(review.tables.join(" ")).toMatch(/customers.*salaries/);
    await admin.ok(manage.publish, publish(review));
    await admin.fails(manage.publish, publish(review), "conflict");
    const events = await server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "public-link.publish"));
    expect(events.map((event) => event.details)).toContainEqual(
      expect.objectContaining({ linkId: link.id, reference: link.reference }),
    );
    const latest = await page();
    expect(latest).toMatchObject({ name: "People", parameters: [] });
    expect(latest.cards).toHaveLength(2);
    expect(await answer(guest, link, latest.publicationId, owned.cardId)).toMatchObject({
      rowCount: 2,
    });
    await guest.fails(
      visit.run,
      { body: { publicationId: original.publicationId, cardId: owned.cardId, parameters: {} } },
      "conflict",
      link.options,
    );
  });

  it("loses a single table even on a warm cache, omits unavailable cards and refuses unknown stored versions", async () => {
    const { admin, server, ids } = w;
    const db = server.services.db;
    const target = { kind: "dashboard" as const, id: ids.dashboard };
    const link = await makeLink(admin, target);
    const guest = server.client();
    const { cards, publicationId } = await guest.ok(visit.page, {}, link.options);
    const salary = cards.find((c) => c.kind === "question" && c.filters.includes("amount"));
    if (salary?.kind !== "question") throw new Error("Missing salary card");
    expect(await answer(guest, link, publicationId, salary.id)).toMatchObject({ rowCount: 3 });
    const standalone = { kind: "question" as const, id: ids.salariesQuestion };
    const direct = await makeLink(admin, standalone);
    await db.update(tables).set({ active: false }).where(eq(tables.id, ids.salaries));
    // A question that can no longer be published must still offer revocation.
    const listed = (await admin.ok(manage.list, { query: standalone })).links.find(
      (l) => l.id === direct.id,
    );
    expect(listed).toMatchObject({ changed: false, revision: 1 });
    await admin.ok(manage.stop, { params: { id: direct.id }, body: { linkRevision: 1 } });
    await admin.fails(manage.preview, { body: { ...standalone, linkId: direct.id } }, "not-found");
    expect(await answer(guest, link, publicationId, salary.id)).toBe(
      "This question cannot be shown.",
    );
    expect(
      await answer(
        guest,
        link,
        publicationId,
        cards.find((c) => c.kind === "question" && !c.filters.length)?.id ?? "",
      ),
    ).toMatchObject({ rowCount: 1 });
    await db
      .update(questions)
      .set({ archivedAt: new Date() })
      .where(eq(questions.id, ids.salariesQuestion));
    const reduced = await makeLink(admin, target);
    expect(names(reduced.preview.omitted)).toEqual([{ text: salary.title }]);
    expect((await guest.ok(visit.page, {}, reduced.options)).cards.map((c) => c.id)).not.toContain(
      salary.id,
    );
    await db
      .update(publicLinks)
      .set({ copy: sql`jsonb_set(${publicLinks.copy},'{version}','100')` })
      .where(eq(publicLinks.id, link.id));
    expect((await guest.fails(visit.page, {}, "not-found", link.options)).message).toBe(
      CLOSED_LINK,
    );
  });
});
