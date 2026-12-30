import {
  CLOSED_LINK,
  call,
  col,
  dashboardRoutes,
  lit,
  newId,
  permissionRoutes,
  publicLinkRoutes,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeLink, sharing } from "./support/public-links.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Whose rights a filter's values are listed by. The questions of its cards
 * are read together, so what each person is told is held here to the cards
 * and the rows that they alone may see, and may see now.
 *
 * The dashboard is in Shared, which everyone may see. Its filter lists the
 * regions of two cards: the orders under 100, whose question is in Shared
 * too, and all orders, whose question is in Finance.
 *
 * | Who | On the orders | Finance |
 * | --- | --- | --- |
 * | an administrator | all | yes |
 * | the analyst | all, by a group's grant | yes, by a group's grant |
 * | the seller | those of EMEA, by a row policy | no |
 * | the viewer | none | no |
 * | a visitor by a link | all, as its maker | yes, as its maker |
 */

let world: World;
let dashboard: string;

beforeAll(async () => {
  world = await buildWorld({ rows: true });
  const { admin, ids } = world;
  const data = await admin.ok(permissionRoutes.data, { params: { id: ids.source } });
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: ids.source },
    body: {
      revision: data.revision,
      grants: data.grants.filter(
        ({ groupId }) => groupId === ids.analysts || groupId === ids.sales,
      ),
    },
  });
  const under: StructuredQuery = {
    ...world.orders(),
    stages: [{ filters: [call("<", [col("total"), lit(100)])] }],
  };
  const save = async (name: string, collectionId: string, query: StructuredQuery) =>
    (await admin.ok(questionRoutes.create, { body: { name, collectionId, query } })).id;
  const questions = [
    await save("Orders under 100", ids.shared, under),
    await save("All orders", ids.finance, world.orders()),
  ];
  const made = await admin.ok(dashboardRoutes.create, {
    body: { name: "Regions", collectionId: ids.shared },
  });
  const target = { type: "column" as const, stage: 0, column: col("region") };
  await admin.ok(dashboardRoutes.save, {
    params: { id: made.id },
    body: {
      revision: made.revision,
      name: "Regions",
      description: null,
      parameters: [
        {
          id: "region",
          name: "Region",
          slug: "region",
          type: "text",
          values: { source: "targets" },
        },
      ],
      tabs: [],
      cards: questions.map((questionId, index) => ({
        id: newId(),
        tabId: null,
        kind: "question" as const,
        questionId,
        x: 0,
        y: index * 4,
        w: 6,
        h: 4,
        wiring: [{ parameterId: "region", target }],
      })),
    },
  });
  dashboard = made.id;
});
afterAll(() => world?.server.stop());

const asked = () => ({ params: { id: dashboard, parameterId: "region" }, body: {} });

/** The regions the filter offers someone, who is told of no card left out. */
async function regions(person: TestClient): Promise<unknown[]> {
  const listed = await person.ok(runRoutes.parameterValues, asked());
  expect(listed.someFailed).toBe(false);
  return listed.values.map(({ value }) => value).toSorted();
}

describe("the values a dashboard's filter offers", () => {
  it("are those of the cards and rows each person may see", async () => {
    expect(await regions(world.admin)).toEqual(["AMER", "APAC", "EMEA"]);
    expect(await regions(world.analyst)).toEqual(["AMER", "APAC", "EMEA"]);
    expect(await regions(world.seller)).toEqual(["EMEA"]);
    await world.viewer.fails(runRoutes.parameterValues, asked(), "forbidden");
  });

  it("are the same for two people who ask at once as for each alone", async () => {
    const people = [world.seller, world.admin, world.seller, world.analyst];
    expect(await Promise.all(people.map(regions))).toEqual([
      ["EMEA"],
      ["AMER", "APAC", "EMEA"],
      ["EMEA"],
      ["AMER", "APAC", "EMEA"],
    ]);
  });

  it("lose a card's at the next request once its question is taken away from someone", async () => {
    const { admin, analyst, ids } = world;
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: content.grants.map((grant) =>
          grant.groupId === ids.analysts && grant.collectionId === ids.finance
            ? { ...grant, level: "none" as const }
            : grant,
        ),
      },
    });
    expect(await regions(analyst)).toEqual(["APAC", "EMEA"]);
    expect(await regions(admin)).toEqual(["AMER", "APAC", "EMEA"]);
  });

  it("are a visitor's by a link's own copy, until the link is taken back", async () => {
    const { admin, server } = world;
    await sharing(admin);
    const link = await makeLink(admin, { kind: "dashboard", id: dashboard });
    const guest = server.client();
    const { publicationId } = await guest.ok(visitorRoutes.page, {}, link.options);
    const body = { publicationId, filterId: "region", parameters: {} };
    const listed = await guest.ok(visitorRoutes.values, { body }, link.options);
    expect(listed.values.map(({ value }) => value).toSorted()).toEqual(["AMER", "APAC", "EMEA"]);

    await admin.ok(publicLinkRoutes.stop, { params: { id: link.id }, body: { linkRevision: 1 } });
    const refused = await guest.fails(visitorRoutes.values, { body }, "not-found", link.options);
    expect(refused.message).toBe(CLOSED_LINK);
  });
});
