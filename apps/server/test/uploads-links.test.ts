import {
  ADMIN_GROUP_ID,
  call,
  col,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { memberships, publicLinks, users } from "../src/db/schema.ts";
import type { Cluster } from "./support/cluster.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { runResult } from "./support/sample-world.ts";
import { TestClient } from "./support/server.ts";
import { uploadsCluster } from "./support/uploads-cluster.ts";

/** What a file's reviewers are told of the public links that read its table, and what visitors then see. */
describe("what a replaced file does to public links", () => {
  const { jobs, progress, sendPart, prepare, cluster } = uploadsCluster("pglite");
  let c: Cluster;
  beforeAll(() => {
    c = cluster();
  });
  it("compares each replacement for the sender, administrator and visitor by confirmed name", async () => {
    const admin = c.client(0, "admin");
    const sender = c.client(1, "analyst");
    await sharing(admin);
    const name = "Freight";
    const made = await prepare(2, null, "analyst");
    expect((await made.confirm(1, name)).status).toBe(200);
    await jobs();
    const table = (await sender.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing uploaded table");
    const visitor = new TestClient(host.novi);
    const base: StructuredQuery = {
      version: 1,
      type: "structured",
      datasourceId: source,
      source: { type: "table", schema: null, table: name },
      stages: [{}],
    };
    const native = (text: string): Query => ({
      version: 1,
      type: "native",
      language: "sql",
      text,
      tags: [],
      datasourceId: source,
    });
    async function create(name: string, query: Query) {
      return (
        await admin.ok(questionRoutes.create, {
          body: { collectionId: ROOT_COLLECTION_ID, name, query },
        })
      ).id;
    }
    const all = await create("All", base);
    const star = await create("Star", native('select * from "Freight"'));
    await runResult(admin, runRoutes.question, { params: { id: star }, body: { fresh: true } });
    const over = (questionId: string): StructuredQuery => ({
      ...base,
      source: { type: "question", questionId },
    });
    const ids = [
      all,
      await create("Named", { ...base, stages: [{ fields: [col("region"), col("n")] }] }),
      await create("Nested", over(all)),
      await create("Joined", {
        ...base,
        stages: [
          {
            joins: [
              {
                alias: "second",
                source: base.source,
                strategy: "left",
                on: call("=", [col("region"), col("region", { join: "second" })]),
              },
            ],
          },
        ],
      }),
      star,
      await create("Named SQL", native("select region,n from main.freight")),
      await create("On SQL", over(star)),
      await create("Alias", native("select *, 7 as extra from Freight")),
      await create("Count", {
        ...base,
        stages: [{ aggregations: [{ name: "Total", expr: call("count", []) }] }],
      }),
    ];
    await create("Computed", native("select * from query_table('Fre' || 'ight')"));
    const links: Awaited<ReturnType<typeof makeLink>>[] = [];
    for (const id of ids) links.push(await makeLink(admin, { kind: "question", id }));
    // Count membership lookups through the public route. Each address
    // must still be decided even when all nine have the same publisher.
    let lookups = 0,
      complete = false;
    const watch = host.stage.hold((sql) => {
      if (sql.includes('from "memberships"')) lookups++;
      return complete;
    });
    watch.release();
    const other =
      (await admin.ok(routes.manage, { params: { id: table.id } }))?.impact.links?.uncertain
        .count ?? 0;
    complete = true;
    expect.soft(lookups).toBeLessThanOrEqual(3);
    // Columns are in the order of the nine addresses above. SQL can change
    // shape only at execution, so R warns about either a loss or a refusal.
    const steps = [
      ["rows", "region,n\nWest,3", "West", 3, "---------", [], [], []],
      ["lost", "region\nWest", "West", null, "FBFFRRRR-", [], [], ["n"]],
      ["returns", "region,n\nWest,95", "West", 95, "----RRRR-", ["n"], [], []],
      ["renamed", "branch,n\nSouth,8", "South", 8, "---------", ["region"], [], []],
      ["alias", "region,n,extra,private_note\nEast,4,6,new", "East", 4, "----RRRR-", [], [], []],
      ["all replaced", "other\nNorth", null, null, "BBBBRRRR-", [], [], ["region", "n"]],
    ] as const;
    let revision = 1;
    for (const [step, body, region, n, states, shown, privateNames, gone] of steps) {
      const draft = async (person: "admin" | "analyst") => {
        const client = person === "admin" ? admin : sender;
        const { id } = await client.ok(routes.begin, {
          body: {
            fileName: "Freight.csv",
            size: body.length,
            target: { mode: "replace", id: table.id, revision },
          },
        });
        const params = { id };
        expect((await sendPart(person === "admin" ? 0 : 1, id, body, person))?.status).toBe(200);
        await client.ok(routes.finish, { params });
        const result = await client.ok(routes.preview, {
          params,
          body: { header: true, ...(step === "renamed" ? { columns: [{ name: "region" }] } : {}) },
        });
        const impact = result.impact;
        const names = [
          "All",
          "Named",
          "Nested",
          "Joined",
          "Star",
          "Named SQL",
          "On SQL",
          "Alias",
          "Count",
        ];
        expect
          .soft(impact.readers, step)
          .toMatchObject(
            person === "admin"
              ? { names: expect.arrayContaining(names) }
              : { names: [], others: 9 },
          );
        if (person === "admin") expect.soft(impact.possibleSql?.names).toContain("Computed");
        expect.soft(impact.links, step).toMatchObject({
          count: links.length + other,
          collisions: { count: step === "alias" ? 1 : step === "returns" ? 4 : 0 },
          columns: {
            shown,
            private: privateNames,
            gone,
            possible:
              step === "alias"
                ? ["extra", "private_note"]
                : step === "all replaced"
                  ? ["other"]
                  : [],
            possibleGone: step === "all replaced" ? ["extra", "private_note"] : [],
          },
        });
        for (const [letter, key] of [
          ["B", "broken"],
          ["F", "fewer"],
          ["R", "atRisk"],
        ] as const) {
          const affected = links.filter((_link, index) => states[index] === letter);
          expect.soft(impact.links?.[key], `${step} ${key}`).toEqual({
            count: affected.length,
            references: person === "admin" ? affected.map((l) => l.reference) : [],
          });
        }
        if (step === "lost") {
          const losses = impact.links?.losses ?? [];
          expect
            .soft(losses.map((l) => l.reference))
            .toEqual(
              person === "admin"
                ? links.filter((_link, i) => states[i] === "F").map((l) => l.reference)
                : [],
            );
          for (const entry of losses) expect.soft(entry.columns).toContain("n");
        }
        if (person === "analyst")
          expect.soft(JSON.stringify(impact)).not.toContain(links[0]?.reference ?? "");
        return { params, token: result.token };
      };
      const check = await draft("admin");
      await admin.ok(routes.discard, { params: check.params });
      const { params, token } = await draft("analyst");
      await sender.ok(routes.confirm, { params, body: { name, token } });
      await jobs();
      expect((await progress(params.id, 1, "analyst")).stage).toBe("done");
      revision++;
      for (const [index, link] of links.entries()) {
        const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
        const actual = await answer(visitor, link, publicationId, publicationId);
        const values = region === null ? [] : n === null ? [[region]] : [[region], [n]];
        const unavailable =
          states[index] === "B" ||
          (index === 5 && n === null) ||
          (index === 6 && n === null) ||
          (index === 7 && step === "alias") ||
          (index === 4 && !region);
        const expected =
          index === 8
            ? [[1]]
            : index === 3
              ? [...values, ...values]
              : index === 7
                ? [...values, [7]]
                : values;
        expect
          .soft(typeof actual === "string" ? actual : actual.data, `${step} ${index}`)
          .toEqual(unavailable ? "This question cannot be shown." : expected);
      }
    }
    for (const link of links)
      await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  });
  it("checks each publisher in either order in the list and file impact", async () => {
    const admin = c.client(0, "admin"),
      other = c.client(1, "emea");
    const userId = (await other.me()).user.id;
    await sharing(admin);
    const name = "Membership";
    const made = await prepare(2);
    expect((await made.confirm(0, name)).status).toBe(200);
    await jobs();
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    if (!table || !source) throw Error("Missing upload");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          version: 1,
          type: "structured",
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{}],
        },
      },
    });
    const target = { kind: "question" as const, id };
    for (const first of [true, false]) {
      await c.db
        .insert(memberships)
        .values({ groupId: ADMIN_GROUP_ID, userId, origin: "manual", createdAt: new Date() });
      const one = await makeLink(first ? other : admin, target);
      const two = await makeLink(first ? admin : other, target);
      const [suspended, live] = first ? [one, two] : [two, one];
      const check = async (state: "deactivated" | "demoted") => {
        const { links } = await admin.ok(publicLinkRoutes.list, { query: target });
        expect
          .soft(links.map((l) => [l.id, l.state]))
          .toEqual([two, one].map((l) => [l.id, l === suspended ? state : "works"]));
        const notice = await admin.ok(routes.manage, { params: { id: table.id } });
        expect.soft(notice?.impact.links).toMatchObject({ count: 1, references: [live.reference] });
      };
      await c.db.update(users).set({ active: false }).where(eq(users.id, userId));
      await check("deactivated");
      await c.db.update(users).set({ active: true }).where(eq(users.id, userId));
      await c.db
        .delete(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.groupId, ADMIN_GROUP_ID)));
      await check("demoted");
      for (const link of [one, two])
        await admin.ok(publicLinkRoutes.stop, {
          params: { id: link.id },
          body: { linkRevision: 1 },
        });
    }
  });

  it("does not promise privacy when one field returns before the question can answer again", async () => {
    const admin = c.client(0, "admin");
    await sharing(admin);
    const name = "Depots";
    const made = await prepare(1);
    expect((await made.confirm(0, name)).status).toBe(200);
    await jobs();
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing upload");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          version: 1,
          type: "structured",
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{ fields: [col("region"), col("n")] }],
        },
      },
    });
    const link = await makeLink(admin, { kind: "question", id });
    const guest = new TestClient(host.novi);
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
    const visit = () => answer(guest, link, publicationId, publicationId);
    const replace = async (revision: number, body: string) => {
      const draft = await prepare(0, { id: table.id, revision, mode: "replace" }, "admin", body);
      expect((await draft.confirm(1, name)).status).toBe(200);
      await jobs();
      return draft.impact.links?.columns;
    };
    await replace(1, "other\nHere");
    expect(await visit()).toBe("This question cannot be shown.");
    const partial = await replace(2, "region,notes\nWest,Private");
    expect.soft(partial).toMatchObject({ possible: ["region"], private: ["notes"] });
    expect(await visit()).toBe("This question cannot be shown.");
    await replace(3, "region,n\nWest,9");
    expect(await visit()).toMatchObject({ data: [["West"], [9]] });
    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  });
  it("does not count a builder the visitor already refuses for an unapproved output as a loss", async () => {
    const admin = c.client(0, "admin");
    await sharing(admin);
    const made = await prepare(2);
    const name = "Narrow";
    expect((await made.confirm(0, name)).status).toBe(200);
    await jobs();
    const table = (await admin.ok(routes.mine, { query: {} })).tables.find((t) => t.name === name);
    const { source } = await admin.ok(routes.permissions, {});
    const host = c.servers[0];
    if (!table || !source || !host) throw Error("Missing upload");
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          type: "structured",
          version: 1,
          datasourceId: source,
          source: { type: "table", schema: null, table: name },
          stages: [{}],
        },
      },
    });
    const link = await makeLink(admin, { kind: "question", id });
    const address = eq(publicLinks.id, link.id);
    const [row] = await c.db.select({ copy: publicLinks.copy }).from(publicLinks).where(address);
    if (row?.copy.version !== 2) throw Error("Missing publication");
    // Model a stored projection narrower than the builder's expansion.
    row.copy.outputs[id] = ["n"];
    await c.db.update(publicLinks).set({ copy: row.copy }).where(address);
    const guest = new TestClient(host.novi);
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
    expect(await answer(guest, link, publicationId, publicationId)).toBe(
      "This question cannot be shown.",
    );
    const remove = await admin.ok(routes.manage, { params: { id: table.id } });
    expect(remove?.impact.links).toMatchObject({ broken: { count: 0 }, columns: { gone: [] } });
    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
  });
});
