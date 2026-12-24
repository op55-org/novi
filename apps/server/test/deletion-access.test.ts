import {
  AGENT_SCOPES,
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  newId,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { builtinTools } from "../src/agents/builtin.ts";
import { deleteForGood as deleteIn, previewDeletion } from "../src/content/deletion.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { addOwnedQuestion } from "./support/dashboards.ts";
import {
  askPreview,
  confirmDeletion,
  type Kind,
  previewOf,
  restore,
  takeOff,
  trash,
} from "./support/deletions.ts";
import { makeGroup, revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Who may delete what for good: whoever may put it in the trash, and only
 * from there. Each row is asked for its preview and deleted for real, with
 * the seal an administrator was shown where the person is shown none, so a
 * refusal is the route's own.
 */

let world: World;
/** May change what is inside Holding, but not one collection in it. */
let partial: TestClient;

beforeAll(async () => {
  world = await buildWorld();
  const group = await makeGroup(world.admin, "Partial");
  partial = await world.server.addUser(world.admin, {
    email: "partial@example.com",
    name: "Pat Partial",
    groupIds: [group],
  });
  const content = await world.admin.ok(permissionRoutes.content, {});
  await world.admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        ...content.grants,
        { groupId: group, collectionId: world.ids.shared, level: "edit" },
        { groupId: group, collectionId: world.ids.finance, level: "none" },
      ],
    },
  });
}, 60_000);
afterAll(() => world?.server.stop());

type Who = "admin" | "analyst" | "seller" | "viewer" | "partial";
const clientOf = (who: Who): TestClient => (who === "partial" ? partial : world[who]);

const collection = async (parentId: string, by: TestClient = world.admin) =>
  (await by.ok(collectionRoutes.create, { body: { name: `C ${newId()}`, parentId } })).id;
const question = async (collectionId: string, by: TestClient = world.admin) =>
  (
    await by.ok(questionRoutes.create, {
      body: { name: `Q ${newId()}`, collectionId, query: world.orders() },
    })
  ).id;
const dashboard = async (collectionId: string, by: TestClient = world.admin) =>
  (await by.ok(dashboardRoutes.create, { body: { name: `D ${newId()}`, collectionId } })).id;
const binned = async (kind: Kind, id: string, by: TestClient = world.admin) => {
  await trash(world.server, by, kind, id);
  return { kind, id };
};

/** What each row is about, made anew for it. */
const things = {
  "a question in the trash": async () => binned("question", await question(world.ids.shared)),
  "a dashboard in the trash": async () => binned("dashboard", await dashboard(world.ids.shared)),
  "a collection in the trash": async () => binned("collection", await collection(world.ids.shared)),
  "a question that was in Sales team": async () =>
    binned("question", await question(world.ids.salesTeam)),
  "a question that was in Finance": async () =>
    binned("question", await question(world.ids.finance)),
  "a question on data they may not see": async () => {
    const { id } = await world.admin.ok(questionRoutes.create, {
      body: {
        name: `Q ${newId()}`,
        collectionId: world.ids.shared,
        query: world.table("salaries"),
      },
    });
    return binned("question", id);
  },
  "a question not in the trash": async () => ({
    kind: "question" as const,
    id: await question(world.ids.shared),
  }),
  "a dashboard not in the trash": async () => ({
    kind: "dashboard" as const,
    id: await dashboard(world.ids.shared),
  }),
  "a collection not in the trash": async () => ({
    kind: "collection" as const,
    id: await collection(world.ids.shared),
  }),
  "a question in a collection in the trash": async () => {
    const outer = await collection(world.ids.shared);
    const id = await question(outer);
    await binned("collection", outer);
    return { kind: "question" as const, id };
  },
  "a question put in the trash before its collection was": async () => {
    const outer = await collection(world.ids.shared);
    const thing = await binned("question", await question(outer));
    await binned("collection", outer);
    return thing;
  },
  "a dashboard's own question, taken off it": async () => {
    const board = await dashboard(world.ids.shared);
    const { id } = await addOwnedQuestion(world.admin, board, {
      name: "Own",
      query: world.orders(),
    });
    await takeOff(world.admin, board, id);
    return { kind: "question" as const, id };
  },
  "a collection in the trash holding one they may not change": async () => {
    const outer = await collection(world.ids.shared);
    const inner = await collection(outer);
    const content = await world.admin.ok(permissionRoutes.content, {});
    const group = content.grants.find(
      (grant) => grant.collectionId === world.ids.shared && grant.level === "edit",
    );
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: group?.groupId ?? EVERYONE_GROUP_ID, collectionId: inner, level: "view" },
        ],
      },
    });
    return binned("collection", outer);
  },
  "a dashboard from the viewer's own collection": async () =>
    binned("dashboard", await dashboard(world.ids.viewerPersonal, world.viewer), world.viewer),
  "the viewer's personal collection": async () => ({
    kind: "collection" as const,
    id: world.ids.viewerPersonal,
  }),
  "the root collection": async () => ({ kind: "collection" as const, id: ROOT_COLLECTION_ID }),
} satisfies Record<string, () => Promise<{ kind: Kind; id: string }>>;

const YES = 200;
const NOT_ALLOWED = 403;
const NOT_THERE = 404;
const NOT_NOW = 409;

/** Who, what, and what both the preview and the deletion answer. */
const rows: [Who, keyof typeof things, number][] = [
  ["admin", "a question in the trash", YES],
  ["analyst", "a question in the trash", YES],
  ["viewer", "a question in the trash", NOT_ALLOWED],
  ["seller", "a question in the trash", NOT_ALLOWED],
  ["admin", "a dashboard in the trash", YES],
  ["analyst", "a dashboard in the trash", YES],
  ["viewer", "a dashboard in the trash", NOT_ALLOWED],
  ["admin", "a collection in the trash", YES],
  ["analyst", "a collection in the trash", YES],
  ["viewer", "a collection in the trash", NOT_ALLOWED],
  ["seller", "a question that was in Sales team", YES],
  ["viewer", "a question that was in Sales team", NOT_THERE],
  ["analyst", "a question that was in Finance", NOT_ALLOWED],
  ["viewer", "a question that was in Finance", NOT_THERE],
  // As putting it in the trash asks nothing of its data, neither does this.
  ["partial", "a question on data they may not see", YES],
  ["analyst", "a question not in the trash", NOT_NOW],
  ["admin", "a question not in the trash", NOT_NOW],
  ["viewer", "a question not in the trash", NOT_ALLOWED],
  ["analyst", "a dashboard not in the trash", NOT_NOW],
  ["analyst", "a collection not in the trash", NOT_NOW],
  ["analyst", "a question in a collection in the trash", NOT_NOW],
  ["analyst", "a question put in the trash before its collection was", YES],
  ["admin", "a dashboard's own question, taken off it", 400],
  ["partial", "a collection in the trash holding one they may not change", NOT_ALLOWED],
  ["admin", "a collection in the trash holding one they may not change", YES],
  ["viewer", "a dashboard from the viewer's own collection", YES],
  ["analyst", "a dashboard from the viewer's own collection", NOT_THERE],
  ["admin", "a dashboard from the viewer's own collection", YES],
  ["viewer", "the viewer's personal collection", NOT_ALLOWED],
  ["analyst", "the viewer's personal collection", NOT_THERE],
  ["admin", "the viewer's personal collection", NOT_ALLOWED],
  ["admin", "the root collection", NOT_ALLOWED],
  ["analyst", "the root collection", NOT_ALLOWED],
];

describe("who may delete what for good", () => {
  it.each(rows)("%s, %s: %i", async (who, what, expected) => {
    const { kind, id } = await things[what]();
    const client = clientOf(who);
    const asked = await askPreview(client, kind, id);
    expect({ preview: asked.status }).toEqual({ preview: expected });
    const revision = await revisionOf(world.server, kind, id);
    const seal =
      asked.status === 200 ? (asked.body as { seal: string }).seal : "not one they were shown";
    const answered = await confirmDeletion(client, kind, id, { revision, seal });
    expect({ deletion: answered.status }).toEqual({ deletion: expected });
    const left = await revisionOf(world.server, kind, id).then(
      () => true,
      () => false,
    );
    expect(left).toBe(expected !== YES);
  });

  it("refuses a revision that is no longer the thing's, to who may delete it", async () => {
    const { kind, id } = await things["a question in the trash"]();
    const shown = await previewOf(world.analyst, kind, id);
    for (const revision of [shown.revision - 1, shown.revision + 1]) {
      const answered = await confirmDeletion(world.analyst, kind, id, { ...shown, revision });
      expect(answered).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    }
    await restore(world.server, world.analyst, kind, id);
    const restored = await confirmDeletion(world.analyst, kind, id, shown);
    expect(restored.status).toBe(409);
  });
});

describe("an agent", () => {
  it("deletes nothing for good, whatever its token and its person may do", async () => {
    const { services } = world.server;
    const person = await loadUserSubject(services.db, (await world.admin.me()).user.id, null);
    if (!person) throw new Error("No administrator.");
    const agent = {
      ...person,
      invocation: {
        tokenId: newId(),
        client: { id: newId(), kind: "personal" as const, name: "An agent" },
        scopes: new Set(AGENT_SCOPES),
        dataSourceIds: null,
        // Named, so it may write where its person may.
        collectionIds: new Set([ROOT_COLLECTION_ID]),
        tool: "delete",
      },
    };
    const checker = accessFor(services, agent);
    const actor = { subject: agent, request: null };
    for (const what of [
      "a question in the trash",
      "a dashboard in the trash",
      "a collection in the trash",
    ] as const) {
      const { kind, id } = await things[what]();
      const shown = await previewOf(world.admin, kind, id);
      const refusal = {
        code: "forbidden",
        message: "An agent cannot delete anything for good. Its person deletes it from the trash.",
      };
      await expect(previewDeletion(services, checker, kind, id)).rejects.toMatchObject(refusal);
      await expect(deleteIn(services, checker, actor, kind, id, shown)).rejects.toMatchObject(
        refusal,
      );
      expect(await revisionOf(world.server, kind, id)).toBe(shown.revision);
    }
  });

  it("has no tool that says it does", () => {
    const tools = builtinTools();
    expect(tools.length).toBeGreaterThan(5);
    expect(
      tools.filter((tool) => /delet|remov|eras|trash/i.test(`${tool.name} ${tool.title}`)),
    ).toEqual([]);
  });
});
