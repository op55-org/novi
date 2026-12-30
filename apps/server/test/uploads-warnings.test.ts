import {
  call,
  col,
  dashboardRoutes,
  newId,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  uploadRoutes as routes,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { ne } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { publicLinks } from "../src/db/schema.ts";
import type { Cluster } from "./support/cluster.ts";
import { documentOf } from "./support/dashboards.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { TestClient } from "./support/server.ts";
import { uploadsCluster } from "./support/uploads-cluster.ts";

/** What a file's reviewers are told of the public links that read its table, and what visitors then see. */
describe("the warnings of a replaced file", () => {
  const { jobs, sendPart, prepare, cluster } = uploadsCluster("pglite");
  let c: Cluster;
  beforeAll(() => {
    c = cluster();
  });

  it("compares the sender and manager warnings with joined, calculated, filter and computed SQL values", async () => {
    const admin = c.client(0, "admin"),
      sender = c.client(1, "analyst");
    await sharing(admin);
    const name = "Schedules";
    for (const [title, body] of [
      [name, "id,region\n1,North"],
      ["Flights", "id,city\n1,Local"],
    ] as const) {
      const made = await prepare(1, null, "analyst", body);
      expect((await made.confirm(1, title)).status).toBe(200);
      await jobs();
    }
    const table = (await sender.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing uploaded table");
    expect(table.canQuery).toBe(false);
    const guest = new TestClient(host.novi);
    const base: StructuredQuery = {
      version: 1,
      type: "structured",
      datasourceId: source,
      source: { type: "table", schema: null, table: name },
      stages: [{}],
    };
    const create = async (query: Query) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name: "Private itinerary", collectionId: ROOT_COLLECTION_ID, query },
        })
      ).id;
    const joined = (left: string): StructuredQuery => ({
      ...base,
      source: { type: "table", schema: null, table: left },
      stages: [
        {
          joins: [
            {
              source: base.source,
              alias: "routes",
              strategy: "left",
              on: call("=", [col("id"), col("id", { join: "routes" })]),
            },
          ],
        },
      ],
    });
    const calculated = await create({
      ...base,
      stages: [
        { fields: [col("id")], custom: [{ name: "label", expr: call("lower", [col("region")]) }] },
      ],
    });
    const ids = {
      joined: await create(joined("Flights")),
      self: await create(joined(name)),
      count: await create({
        ...base,
        stages: [{ aggregations: [{ name: "records", expr: call("count", [col("region")]) }] }],
      }),
      expression: await create({
        ...base,
        source: { type: "question", questionId: calculated },
        stages: [{ fields: [col("label")] }],
      }),
      renamed: await create({
        ...base,
        stages: [{ breakouts: [{ name: "destination", expr: col("region") }] }],
      }),
      filter: await create({ ...base, stages: [{ fields: [col("id")] }] }),
      sql: await create({
        version: 1,
        datasourceId: source,
        type: "native",
        language: "sql",
        text: "select region as destination from query_table('Sched'||'ules')",
        tags: [],
      }),
    };
    const boards = {
      filter: await boardWithChoices(admin, ids.filter),
      fixed: await boardWithChoices(admin, ids.filter, true),
    };
    const kinds = [
      "joined",
      "self",
      "expression",
      "count",
      "renamed",
      "filter",
      "fixed",
      "sql",
    ] as const;
    const pages = new Map<string, Awaited<ReturnType<typeof publish>>>();
    const publish = async (kind: (typeof kinds)[number]) => {
      const link = await makeLink(
        admin,
        kind === "filter" || kind === "fixed"
          ? { kind: "dashboard", id: boards[kind] }
          : { kind: "question", id: ids[kind] },
      );
      const { publicationId, cards } = await guest.ok(visitorRoutes.page, {}, link.options);
      return { link, publicationId, cardId: cards[0]?.id ?? "" };
    };
    for (const kind of kinds) pages.set(kind, await publish(kind));
    const pageOf = (kind: string) => {
      const page = pages.get(kind);
      if (!page) throw Error("Missing page");
      return page;
    };
    /** Leaves one link live, so what a review says is said of it; or all of them. */
    const live = async (id: string | null) => {
      await c.db.update(publicLinks).set({ stoppedAt: null });
      if (id !== null)
        await c.db
          .update(publicLinks)
          .set({ stoppedAt: new Date(), sealedToken: null })
          .where(ne(publicLinks.id, id));
    };
    const outputsOf = (kind: string) =>
      kind === "count"
        ? ["records"]
        : kind === "expression"
          ? ["label"]
          : kind === "renamed"
            ? ["destination"]
            : kind === "self"
              ? ["region", "routes__region"]
              : ["routes__region"];
    let revision = 1;
    for (const [step, body, value] of [
      ["drop", "id\n1", null],
      ["return", "id,region\n1,York", "York"],
      ["reuse", "id,place\n1,Bath", "Bath"],
    ] as const) {
      const lost = step === "drop";
      const upload = async (person: "admin" | "analyst") => {
        const client = person === "admin" ? admin : sender;
        const { id } = await client.ok(routes.begin, {
          body: {
            fileName: "Data.csv",
            size: body.length,
            target: { mode: "replace", id: table.id, revision },
          },
        });
        const params = { id };
        expect((await sendPart(person === "admin" ? 0 : 1, id, body, person))?.status).toBe(200);
        await client.ok(routes.finish, { params });
        return {
          discard: () => client.ok(routes.discard, { params }),
          confirm: (token: string) => client.ok(routes.confirm, { params, body: { token, name } }),
          review: () =>
            client.ok(routes.preview, {
              params,
              body: {
                header: true,
                ...(step === "reuse" ? { columns: [{}, { name: "region" }] } : {}),
              },
            }),
        };
      };
      const managers = await upload("admin");
      const senders = await upload("analyst");
      for (const kind of kinds) {
        const { link } = pageOf(kind);
        await live(link.id);
        const filter = kind === "filter" || kind === "fixed";
        const joined = kind === "joined" || kind === "self";
        const sql = kind === "sql";
        const calculated = kind === "count";
        const outputs = outputsOf(kind);
        const label = `${kind} ${step}`;
        const { links } = (await managers.review()).impact;
        const show = !lost && !sql && !filter;
        expect.soft(links, label).toMatchObject({
          count: 1,
          references: [link.reference],
          broken: { count: +(lost && !joined && !sql && !filter) },
          filters: { count: +(lost && filter) },
          fewer: { count: +(lost && joined) },
          uncertain: { count: +sql },
          atRisk: { count: +(sql && step !== "reuse") },
          columns: {
            shown: show && !calculated ? ["region"] : [],
            used: show && calculated ? ["region"] : [],
            choices: kind === "filter" && !lost ? ["region"] : [],
            possible: sql && !lost ? ["region"] : [],
            private: kind === "fixed" && step === "return" ? ["region"] : [],
            gone: lost && !sql && !filter ? ["region"] : [],
          },
        });
        if (show)
          expect.soft(links?.exposures, label).toEqual([
            {
              reference: link.reference,
              field: "region",
              outputs,
              ...(calculated
                ? { calculated: true, calculation: "Count of region", used: true }
                : kind === "expression"
                  ? { calculated: true, calculation: "lowercase region" }
                  : {}),
            },
          ]);
        if (lost && joined)
          expect
            .soft(links?.losses, label)
            .toEqual([{ reference: link.reference, columns: outputs }]);
      }
      // Who sends the file is told of all of them at once as much as a manager is, and none by name.
      await live(null);
      const whole = (await managers.review()).impact.links;
      expect(whole?.count).toBe(kinds.length);
      const { impact, token } = await senders.review();
      const unnamed = (key: string, value: unknown) =>
        key === "references" ? [] : key === "exposures" || key === "losses" ? undefined : value;
      expect.soft(impact.links, step).toMatchObject(JSON.parse(JSON.stringify(whole, unnamed)));
      expect.soft([impact.links?.exposures ?? [], impact.links?.losses ?? []]).toEqual([[], []]);
      expect
        .soft(JSON.stringify(impact), step)
        .not.toMatch(/routes__region|Private itinerary|destination|Private filter|L[0-9A-Z]{7}/);
      await managers.discard();
      await senders.confirm(token);
      await jobs();
      revision++;
      for (const kind of kinds) {
        const { link, publicationId, cardId } = pageOf(kind);
        const label = `${kind} ${step}`;
        const actual = await answer(guest, link, publicationId, cardId);
        if (kind === "filter" || kind === "fixed") {
          expect.soft(actual, label).toMatchObject({ data: [[1]] });
          const choices = await guest.call(
            visitorRoutes.values,
            { body: { publicationId, filterId: "where", parameters: {} } },
            link.options,
          );
          if (kind === "fixed")
            expect.soft(choices.body, label).toMatchObject({ values: [{ value: "Preset" }] });
          else if (lost) expect.soft(choices.status).toBe(503);
          else expect.soft(choices.body, label).toMatchObject({ values: [{ value }] });
        } else if (lost && kind !== "joined" && kind !== "self")
          expect.soft(actual, label).toBe("This question cannot be shown.");
        else {
          if (typeof actual === "string") throw Error(`${label} ${actual}`);
          for (const output of kind === "sql" ? ["destination"] : outputsOf(kind)) {
            const index = actual.columns.findIndex((c) => c.name === output);
            expect.soft(index >= 0, label).toBe(!lost);
            if (value)
              expect
                .soft(actual.data[index], label)
                .toEqual([
                  kind === "count" ? 1 : kind === "expression" ? value.toLowerCase() : value,
                ]);
          }
        }
      }
    }
  });
});

async function boardWithChoices(admin: TestClient, questionId: string, fixed = false) {
  const { id } = await admin.ok(dashboardRoutes.create, {
    body: { name: "Private filter", collectionId: ROOT_COLLECTION_ID },
  });
  const params = { id };
  const doc = documentOf(await admin.ok(dashboardRoutes.get, { params }));
  await admin.ok(dashboardRoutes.save, {
    params,
    body: {
      ...doc,
      parameters: [
        {
          id: "where",
          slug: "where",
          name: "Region",
          type: "text",
          values: fixed
            ? { source: "list", options: [{ value: "Preset" }] }
            : { source: "targets" },
        },
      ],
      cards: [
        {
          id: newId(),
          kind: "question",
          questionId,
          tabId: null,
          x: 0,
          y: 0,
          w: 10,
          h: 5,
          wiring: [
            { parameterId: "where", target: { type: "column", stage: 0, column: col("region") } },
          ],
        },
      ],
    },
  });
  return id;
}
