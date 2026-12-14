import {
  dashboardRoutes as boards,
  CLOSED_LINK,
  EVERYONE_GROUP_ID,
  publicLinkRoutes as manage,
  newId,
  permissionRoutes,
  questionRoutes,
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
import { TEST_KEY } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

describe("a published copy", () => {
  let w: World;
  beforeAll(async () => {
    w = await buildWorld({ rows: true });
    await sharing(w.admin);
  }, 60000);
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
    const link = await makeLink(admin, { kind: "question", id });
    const guest = server.client();
    const page = await guest.ok(visit.page, {}, link.options);
    expect(JSON.stringify(page)).not.toMatch(/public.orders|select id|field-filter/);
    expect(JSON.stringify(page)).not.toContain(id);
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
    const { subject } = await openPublicLink(
      server.services,
      (await makeLink(admin, { kind: "question", id: ids.ordersQuestion })).token,
      null,
    );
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
    expect((await admin.ok(manage.list, { query: target })).links[0]?.changed).toBe(true);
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
    expect(review.changes.join(" ")).toContain("People");
    expect(review.tables.join(" ")).toMatch(/customers.*salaries/);
    await admin.ok(manage.publish, publish(review));
    await admin.fails(manage.publish, publish(review), "conflict");
    const events = await server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "public-link.publish"));
    expect(events.map((event) => event.details)).toContainEqual(
      expect.objectContaining({ linkId: link.id }),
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
    await db.update(tables).set({ active: false }).where(eq(tables.id, ids.salaries));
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
    expect(reduced.preview.omitted).toEqual([salary.title]);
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
