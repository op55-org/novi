import {
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  lit,
  MAX_QUESTION_BYTES,
  newId,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  runRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A collection, question, or dashboard a person may not see answers every
 * route that names it exactly as one that does not exist, whatever the
 * request sends: an oversized change, a wrong revision, the right one, a
 * guess of its query. Access is decided before anything of the thing is
 * read, compared, or told.
 */

type Kind = "collection" | "question" | "dashboard";

interface Probe {
  label: string;
  kind: Kind;
  /** The request for one id, with what it sends. */
  send: (client: TestClient, id: string, revision: number) => Promise<unknown>;
}

describe("something a person may not see", () => {
  let world: World;
  /** In Finance (none to the viewer and the seller), and in the analyst's personal collection. */
  const hidden: { kind: Kind; id: string; where: string }[] = [];
  let probes: Probe[];

  beforeAll(async () => {
    world = await buildWorld();
    const board = await world.admin.ok(dashboardRoutes.create, {
      body: { name: "Finance board", collectionId: world.ids.finance },
    });
    const analystPersonal = (await world.analyst.me()).user.personalCollectionId;
    const plans = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Plans", parentId: analystPersonal },
    });
    const layoffs = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Layoff plan", collectionId: analystPersonal, query: world.orders() },
    });
    const private_ = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Private board", collectionId: analystPersonal },
    });
    hidden.push(
      { kind: "collection", id: world.ids.finance, where: "Finance" },
      { kind: "question", id: world.ids.financeQuestion, where: "Finance" },
      { kind: "dashboard", id: board.id, where: "Finance" },
      { kind: "collection", id: plans.id, where: "someone's personal collection" },
      { kind: "question", id: layoffs.id, where: "someone's personal collection" },
      { kind: "dashboard", id: private_.id, where: "someone's personal collection" },
    );

    const stored = {
      ...world.table("orders"),
      stages: [{ filters: [call(">", [col("total"), lit(0)])] }],
    };
    const big = { type: "table", settings: { pad: "x".repeat(300 * 1024) } };
    const call_ = <R extends RouteContract>(client: TestClient, route: R, input: RouteInput<R>) =>
      client.call(route, input).then((answer) => ({ status: answer.status, body: answer.body }));
    const theirs = (client: TestClient) => client.me().then((me) => me.user.personalCollectionId);
    probes = [
      {
        label: "read",
        kind: "collection",
        send: (c, id) => call_(c, collectionRoutes.get, { params: { id } }),
      },
      {
        label: "list what it holds",
        kind: "collection",
        send: (c, id) => call_(c, collectionRoutes.items, { params: { id } }),
      },
      {
        label: "read it as the tree lists it",
        kind: "collection",
        send: (c, id) => call_(c, collectionRoutes.node, { params: { id } }),
      },
      {
        label: "list its collections",
        kind: "collection",
        send: (c, id) => call_(c, collectionRoutes.children, { params: { id } }),
      },
      ...[1, 2, 99].map(
        (offset): Probe => ({
          label: `rename, revision read + ${offset - 1}`,
          kind: "collection",
          send: (c, id, revision) =>
            call_(c, collectionRoutes.update, {
              params: { id },
              body: { revision: revision + offset - 1, name: "x" },
            }),
        }),
      ),
      ...[0, 98].map(
        (offset): Probe => ({
          label: `move, revision read + ${offset}`,
          kind: "collection",
          send: async (c, id, revision) =>
            call_(c, collectionRoutes.move, {
              params: { id },
              body: { revision: revision + offset, parentId: await theirs(c) },
            }),
        }),
      ),
      {
        label: "trash",
        kind: "collection",
        send: (c, id, revision) =>
          call_(c, collectionRoutes.trash, { params: { id }, body: { revision } }),
      },
      {
        label: "restore",
        kind: "collection",
        send: (c, id, revision) =>
          call_(c, collectionRoutes.restore, { params: { id }, body: { revision } }),
      },
      {
        label: "make one in it",
        kind: "collection",
        send: (c, id) => call_(c, collectionRoutes.create, { body: { name: "x", parentId: id } }),
      },
      {
        label: "make a question in it, oversized",
        kind: "collection",
        send: (c, id) =>
          call_(c, questionRoutes.create, {
            body: { name: "x", collectionId: id, query: world.orders(), visualization: big },
          }),
      },
      {
        label: "make a dashboard in it",
        kind: "collection",
        send: (c, id) =>
          call_(c, dashboardRoutes.create, { body: { name: "x", collectionId: id } }),
      },
      {
        label: "read",
        kind: "question",
        send: (c, id) => call_(c, questionRoutes.get, { params: { id } }),
      },
      {
        label: "an oversized chart",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.update, {
            params: { id },
            body: { revision, visualization: big },
          }),
      },
      {
        label: "a rename at a wrong revision",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.update, {
            params: { id },
            body: { revision: revision + 98, name: "x" },
          }),
      },
      {
        label: "a rename at the right revision",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.update, { params: { id }, body: { revision, name: "x" } }),
      },
      {
        label: "its query, guessed right",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.update, { params: { id }, body: { revision, query: stored } }),
      },
      {
        label: "its query, guessed wrong",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.update, {
            params: { id },
            body: { revision, query: world.table("orders") },
          }),
      },
      {
        label: "move",
        kind: "question",
        send: async (c, id, revision) =>
          call_(c, questionRoutes.move, {
            params: { id },
            body: { revision, collectionId: await theirs(c) },
          }),
      },
      {
        label: "trash",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.trash, { params: { id }, body: { revision } }),
      },
      {
        label: "restore",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, questionRoutes.restore, { params: { id }, body: { revision } }),
      },
      {
        label: "download",
        kind: "question",
        send: (c, id, revision) =>
          call_(c, runRoutes.downloadQuestion, {
            params: { id },
            body: { format: "csv", revision },
          }),
      },
      {
        label: "read",
        kind: "dashboard",
        send: (c, id) => call_(c, dashboardRoutes.get, { params: { id } }),
      },
      ...[0, 98].map(
        (offset): Probe => ({
          label: `save, revision read + ${offset}`,
          kind: "dashboard",
          send: (c, id, revision) =>
            call_(c, dashboardRoutes.save, {
              params: { id },
              body: {
                revision: revision + offset,
                name: "x",
                description: null,
                parameters: [],
                tabs: [],
                cards: [],
              },
            }),
        }),
      ),
      {
        label: "save, oversized",
        kind: "dashboard",
        send: (c, id, revision) =>
          call_(c, dashboardRoutes.save, {
            params: { id },
            body: {
              revision,
              name: "x",
              description: null,
              parameters: [],
              tabs: [],
              cards: Array.from({ length: 100 }, (_, index) => ({
                id: newId(),
                tabId: null,
                kind: "text" as const,
                text: "x".repeat(19_000),
                x: 0,
                y: index,
                w: 1,
                h: 1,
              })),
            },
          }),
      },
      {
        label: "move",
        kind: "dashboard",
        send: async (c, id, revision) =>
          call_(c, dashboardRoutes.move, {
            params: { id },
            body: { revision, collectionId: await theirs(c) },
          }),
      },
      {
        label: "trash",
        kind: "dashboard",
        send: (c, id, revision) =>
          call_(c, dashboardRoutes.trash, { params: { id }, body: { revision } }),
      },
      {
        label: "restore",
        kind: "dashboard",
        send: (c, id, revision) =>
          call_(c, dashboardRoutes.restore, { params: { id }, body: { revision } }),
      },
      {
        label: "what deleting it for good would take",
        kind: "collection",
        send: (c, id) => call_(c, collectionRoutes.deletePreview, { params: { id } }),
      },
      ...[0, 98].map(
        (offset): Probe => ({
          label: `delete for good, revision read + ${offset}`,
          kind: "collection",
          send: (c, id, revision) =>
            call_(c, collectionRoutes.delete, {
              params: { id },
              body: { revision: revision + offset, seal: "guessed" },
            }),
        }),
      ),
      {
        label: "what deleting it for good would take",
        kind: "question",
        send: (c, id) => call_(c, questionRoutes.deletePreview, { params: { id } }),
      },
      ...[0, 98].map(
        (offset): Probe => ({
          label: `delete for good, revision read + ${offset}`,
          kind: "question",
          send: (c, id, revision) =>
            call_(c, questionRoutes.delete, {
              params: { id },
              body: { revision: revision + offset, seal: "guessed" },
            }),
        }),
      ),
      {
        label: "what deleting it for good would take",
        kind: "dashboard",
        send: (c, id) => call_(c, dashboardRoutes.deletePreview, { params: { id } }),
      },
      ...[0, 98].map(
        (offset): Probe => ({
          label: `delete for good, revision read + ${offset}`,
          kind: "dashboard",
          send: (c, id, revision) =>
            call_(c, dashboardRoutes.delete, {
              params: { id },
              body: { revision: revision + offset, seal: "guessed" },
            }),
        }),
      ),
      {
        label: "a filter's values",
        kind: "dashboard",
        send: (c, id) =>
          call_(c, runRoutes.parameterValues, {
            params: { id, parameterId: "region" },
            body: {},
          }),
      },
    ];
  });
  afterAll(() => world.server.stop());

  it("answers every route as for an id that names nothing, whatever is sent", async () => {
    const differences: string[] = [];
    let compared = 0;
    for (const who of ["viewer", "seller"] as const) {
      const client = world[who];
      for (const probe of probes) {
        const missing = await probe.send(client, newId(), 1);
        expect(missing).toEqual({
          status: 404,
          body: {
            error: {
              code: "not-found",
              message: `There is no such ${probe.kind}, or you do not have access to it.`,
            },
          },
        });
        for (const thing of hidden.filter((each) => each.kind === probe.kind)) {
          const revision = await revisionOf(world.server, thing.kind, thing.id);
          const answer = await probe.send(client, thing.id, revision);
          compared++;
          if (JSON.stringify(answer) !== JSON.stringify(missing)) {
            differences.push(
              `${who} / ${probe.kind} in ${thing.where} / ${probe.label}: ${JSON.stringify(answer).slice(0, 300)}`,
            );
          }
        }
      }
    }
    expect(differences).toEqual([]);
    expect(compared).toBeGreaterThan(100);
  });

  it("tells someone who may see it, but not change it, so, before its revision", async () => {
    // Analysts may see Finance and not change it.
    const revision = await revisionOf(world.server, "collection", world.ids.finance);
    for (const sent of [revision, revision + 5]) {
      const refused = await world.analyst.fails(
        collectionRoutes.update,
        { params: { id: world.ids.finance }, body: { revision: sent, name: "x" } },
        "forbidden",
      );
      expect(refused.message).toBe(
        "You can see this collection but not change it. Ask an administrator for edit access.",
      );
    }
  });

  it("tells nothing of a query to someone who may change the question but not see its data", async () => {
    // The seller may edit Sales team, and may not read hr.salaries.
    const made = await world.admin.ok(questionRoutes.create, {
      body: { name: "Pay", collectionId: world.ids.salesTeam, query: world.table("salaries") },
    });
    const answers = new Set<string>();
    for (const query of [world.table("salaries"), world.table("customers")]) {
      const answer = await world.seller.call(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, query },
      });
      answers.add(JSON.stringify(answer.body));
    }
    const big = await world.seller.call(questionRoutes.update, {
      params: { id: made.id },
      body: {
        revision: made.revision,
        visualization: { type: "table", settings: { pad: "x".repeat(300 * 1024) } },
      },
    });
    expect([...answers]).toHaveLength(1);
    expect(JSON.stringify(big.body)).not.toMatch(/\d+ KB, and/);
    // A rename it may make.
    const renamed = await world.seller.ok(questionRoutes.update, {
      params: { id: made.id },
      body: { revision: made.revision, name: "Pay of the team" },
    });
    expect(renamed).toMatchObject({ outline: true, name: "Pay of the team" });
  });

  it("bounds only what someone sent who may change a question but not see its data", async () => {
    // Two questions the seller may not see, one with a far larger query than the other.
    const small = await world.admin.ok(questionRoutes.create, {
      body: {
        name: "Small pay",
        collectionId: world.ids.salesTeam,
        query: world.table("salaries"),
      },
    });
    const filters = Array.from({ length: 200 }, (_, index) =>
      call(">", [col("amount"), lit(index)]),
    );
    const large = await world.admin.ok(questionRoutes.create, {
      body: {
        name: "Large pay",
        collectionId: world.ids.salesTeam,
        query: { ...world.table("salaries"), stages: [{ filters }] },
      },
    });
    const chart = (pad: number) => ({ type: "table", settings: { pad: "x".repeat(pad) } });
    const wrapper = Buffer.byteLength(JSON.stringify(chart(0)), "utf8");
    // Charts on either side of the bound, sent with a revision that is never right: what is
    // refused, and in what words, follows from what was sent alone, the same for both.
    for (const pad of [
      MAX_QUESTION_BYTES - wrapper - 20_000,
      MAX_QUESTION_BYTES - wrapper,
      MAX_QUESTION_BYTES - wrapper + 1,
    ]) {
      const answers = new Set<string>();
      for (const id of [small.id, large.id]) {
        const answer = await world.seller.call(questionRoutes.update, {
          params: { id },
          body: { revision: 999, visualization: chart(pad) },
        });
        answers.add(JSON.stringify({ status: answer.status, body: answer.body }));
      }
      expect([...answers]).toHaveLength(1);
      const [only] = [...answers];
      expect(only).not.toMatch(/pay/i);
      expect(only).toMatch(
        pad > MAX_QUESTION_BYTES - wrapper ? /too large/ : /changed this question/,
      );
    }
  });
});

describe("an id named as a dashboard's own question", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("is answered one way when another question has it, whatever it is and whoever may see it", async () => {
    const { admin, ids } = world;
    const card = (questionId: string) => ({
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId,
      x: 0,
      y: 0,
      w: 6,
      h: 4,
      overrides: {},
      wiring: [],
    });
    // A dashboard's own question, on a board in Finance (hidden from the seller) and one in Shared.
    const ownOf = async (collectionId: string) => {
      const board = await admin.ok(dashboardRoutes.create, {
        body: { name: "Board", collectionId },
      });
      const id = newId();
      await admin.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          revision: board.revision,
          name: "Board",
          description: null,
          parameters: [],
          tabs: [],
          cards: [card(id)],
          questions: [
            {
              id,
              name: "Its own",
              description: null,
              query: world.orders(),
              visualization: { type: "table", settings: {} },
            },
          ],
        },
      });
      return id;
    };
    const trashed = await admin.ok(questionRoutes.create, {
      body: { name: "Gone", collectionId: ids.shared, query: world.orders() },
    });
    await admin.ok(questionRoutes.trash, {
      params: { id: trashed.id },
      body: { revision: trashed.revision },
    });
    const taken: [string, string][] = [
      ["a question in a collection they may not open", ids.financeQuestion],
      ["a question they may see", ids.ordersQuestion],
      ["a question whose data they may not see", ids.salariesQuestion],
      ["another dashboard's, which they may not open", await ownOf(ids.finance)],
      ["another dashboard's, which they may see", await ownOf(ids.shared)],
      ["a question in the trash", trashed.id],
    ];
    const personal = (await world.seller.me()).user.personalCollectionId;
    const save = async (questionId: string, revision?: number) => {
      const board = await world.seller.ok(dashboardRoutes.create, {
        body: { name: "Probe", collectionId: personal },
      });
      const answer = await world.seller.call(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          revision: board.revision,
          name: "Probe",
          description: null,
          parameters: [],
          tabs: [],
          cards: [card(questionId)],
          questions: [
            {
              id: questionId,
              ...(revision === undefined ? {} : { revision }),
              name: "Mine",
              description: null,
              query: world.orders(),
              visualization: { type: "table", settings: {} },
            },
          ],
        },
      });
      return { status: answer.status, body: answer.body };
    };
    const answers = new Map<string, string[]>();
    for (const [what, id] of taken) {
      for (const revision of [undefined, 1, 5]) {
        const answer = JSON.stringify(await save(id, revision));
        answers.set(answer, [...(answers.get(answer) ?? []), `${what}, revision ${revision}`]);
      }
    }
    expect([...answers.values()]).toHaveLength(1);
    expect(JSON.parse([...answers.keys()][0] ?? "{}")).toEqual({
      status: 409,
      body: {
        error: {
          code: "conflict",
          message:
            "The dashboard's question “Mine” has an id another question has. Give it a new id, then save again.",
        },
      },
    });
    // An id nothing has makes the question.
    expect((await save(newId())).status).toBe(200);
  });
});
