import { DatabaseSync } from "node:sqlite";
import { EngineInterrupted, EngineRestarted } from "@novi/connectors";
import {
  publicLinkRoutes as links,
  type ParameterValue,
  questionRoutes,
  type TemplateTag,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

describe("SQL at publication", () => {
  let world: SampleWorld;
  let db: DatabaseSync;
  beforeAll(async () => {
    world = await buildSampleWorld();
    await sharing(world.clients.admin);
    db = new DatabaseSync(world.samplePath);
    db.exec("CREATE TABLE weeks(day DATE); INSERT INTO weeks VALUES ('2026-03-01')");
    await syncDatasource(world.server.services, world.ids.source);
  });
  afterAll(async () => {
    db?.close();
    await world?.stop();
  });
  async function save(text: string, tags: TemplateTag[] = []) {
    const { id } = await world.clients.admin.ok(questionRoutes.create, {
      body: { name: "Weekly", collectionId: world.ids.shared, query: world.native(text, tags) },
    });
    return { kind: "question" as const, id };
  }
  it("never executes SQL when listing addresses or opening Share", async () => {
    const target = await save("select count(*) as n from weeks");
    const admin = world.clients.admin;
    await makeLink(admin, target);
    const spy = vi.spyOn(world.server.services.connections, "lease");
    try {
      for (const query of [{}, target]) await admin.ok(links.list, { query });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses a failed observation even when a previous review succeeded", async () => {
    db.exec("CREATE VIEW to_review AS SELECT 1 AS amount");
    const target = await save("select * from to_review");
    const admin = world.clients.admin;
    const { seal, revision } = await admin.ok(links.preview, { body: target });
    db.exec("DROP VIEW to_review");
    for (const reply of [
      await admin.call(links.preview, { body: target }),
      await admin.call(links.make, {
        body: { target, seal, revision, ends: null, label: "Blind", lifetime: 60 },
      }),
    ])
      expect.soft(reply.body).toMatchObject({
        error: { code: "invalid-query", message: expect.stringMatching(/Weekly.*SQL/) },
      });
    expect((await admin.ok(links.list, { query: target })).links).toEqual([]);
  });
  it("refuses SQL that cannot run with any value", async () => {
    const target = await save("select {{v}} as amount from missing_table", [
      { name: "v", kind: "value", type: "text" },
    ]);
    const admin = world.clients.admin;
    for (const v of ["Bath", "York"]) {
      await admin.fails(
        links.preview,
        { body: { ...target, reviewValues: { [target.id]: { v } } } },
        "invalid-query",
      );
    }
    expect((await admin.ok(links.list, { query: target })).links).toEqual([]);
  });
  it.each([new EngineInterrupted(), new EngineRestarted()])(
    "propagates a host failure on confirmation and stores no address · $message",
    async (failure) => {
      const admin = world.clients.admin;
      const target = await save("select 1 as amount");
      const { seal, revision } = await admin.ok(links.preview, { body: target });
      const spy = vi
        .spyOn(world.server.services.connections, "lease")
        .mockRejectedValueOnce(failure);
      try {
        const error = await admin.fails(
          links.make,
          { body: { target, seal, revision, ends: null, label: "Stopped", lifetime: 60 } },
          "query-failed",
        );
        expect(error.message).toBe(failure.message);
      } finally {
        spy.mockRestore();
      }
      expect((await admin.ok(links.list, { query: target })).links).toEqual([]);
    },
  );
  const day = "2026-03-01";
  const cases: [string, TemplateTag[], ParameterValue?][] = [
    ["no variables", []],
    ["default", [{ name: "v", type: "text", kind: "value", default: "Bath" }]],
    ["text", [{ name: "v", type: "text", kind: "value" }], " Bath "],
    ["number", [{ name: "v", type: "number", kind: "value" }], "7"],
    ["boolean", [{ name: "v", type: "boolean", kind: "value" }], false],
    ["date", [{ name: "v", type: "date", kind: "value" }], day],
    [
      "date range",
      [
        {
          name: "v",
          type: "date-range",
          kind: "field-filter",
          required: true,
          field: { schema: null, table: "weeks", column: "day" },
        },
      ],
      { type: "absolute", from: day, to: day },
    ],
  ];
  it.each(cases)("reviews and publishes with %s", async (kind, tags, value) => {
    const admin = world.clients.admin;
    const target = await save(
      kind === "date range"
        ? "select count(*) as amount from weeks where {{v}}"
        : tags.length
          ? "select {{v}} as amount"
          : "select 4 as amount",
      tags,
    );
    const reviewValues = value === undefined ? undefined : { [target.id]: { v: value } };
    if (reviewValues) {
      const refusal = await admin.fails(links.preview, { body: target }, "invalid-request");
      expect(refusal.details?.reviewInputs).toMatchObject([
        { id: target.id, parameters: [{ id: "v" }] },
      ]);
    }
    const preview = await admin.ok(links.preview, { body: { ...target, reviewValues } });
    expect(preview.contents.questions[0]?.outputs).toEqual(["amount"]);
    expect(preview.reviewValues).toEqual(reviewValues);
    const { seal, revision } = preview;
    const body = {
      target,
      revision,
      seal,
      label: "Review",
      lifetime: 60 as const,
      ends: null,
      reviewValues,
    };
    if (kind === "text")
      await admin.fails(
        links.make,
        { body: { ...body, reviewValues: { [target.id]: { v: "Other" } } } },
        "conflict",
      );
    const made = await admin.ok(links.make, { body });
    const visitor = world.server.client();
    const { token } = await admin.ok(links.address, { params: { id: made.id } });
    const link = { ...made, token, preview, options: { headers: { "x-novi-link": token } } };
    const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
    const result = await answer(
      visitor,
      link,
      publicationId,
      publicationId,
      value === undefined ? {} : { v: kind === "text" ? "York" : value },
    );
    expect(result).toMatchObject({ columns: [{ name: "amount" }], rowCount: 1 });
    if (kind === "text") expect(result).toMatchObject({ data: [["York"]] });
  });
});
