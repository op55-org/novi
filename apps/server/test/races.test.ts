import { call, col, lit, questionRoutes } from "@novi/core";
import { describe, expect, it } from "vitest";
import { openGatedDatabase } from "./support/gate.ts";
import { buildWorld } from "./support/world.ts";

/**
 * Two requests interleaved on PGlite: one is held where its transaction
 * begins, after everything it decides before it, while the other runs
 * whole. What the held one writes is decided again against the row it
 * locked.
 */

describe("a question's query, changed while another change waits", () => {
  it("is not written back by someone who may not change it, over a revision they did not read", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      // The seller may edit Sales team and see customers, not query them.
      const plain = world.table("customers");
      const filtered = {
        ...plain,
        stages: [{ filters: [call("!=", [col("name"), lit("Internal test account")])] }],
      };
      const made = await world.admin.ok(questionRoutes.create, {
        body: { name: "Customers", collectionId: world.ids.salesTeam, query: plain },
      });
      const seen = await world.seller.ok(questionRoutes.get, { params: { id: made.id } });
      expect(seen.canEditQuery).toBe(false);
      await world.seller.fails(
        questionRoutes.update,
        { params: { id: made.id }, body: { revision: seen.revision, query: filtered } },
        "forbidden",
      );

      // The seller sends the query as it is, over the revision about to exist.
      const held = gate.hold({ transaction: true });
      const racing = world.seller.call(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision + 1, query: plain },
      });
      await held.reached;
      const narrowed = await world.admin.ok(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, query: filtered },
      });
      held.release();
      const answer = await racing;
      expect(answer.status).toBe(409);
      expect(answer.body).toEqual({
        error: {
          code: "conflict",
          message:
            "Someone changed this question since you opened it. Reload it to see their changes, then make yours again.",
        },
      });
      const after = await world.admin.ok(questionRoutes.get, { params: { id: made.id } });
      expect(after.revision).toBe(narrowed.revision);
      expect(after.query).toEqual(filtered);
      expect(after.updatedBy?.name).toBe("Ada Admin");
    } finally {
      await world.server.stop();
    }
  });

  it("keeps the result columns of the query it holds when a rename waits behind a change of query", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const made = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Orders", collectionId: world.ids.shared, query: world.table("orders") },
      });
      const held = gate.hold({ transaction: true });
      // A rename that sends the query unchanged, as an editor's form does.
      const renaming = world.analyst.call(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision + 1, name: "Customers", query: world.table("orders") },
      });
      await held.reached;
      const changed = await world.admin.ok(questionRoutes.update, {
        params: { id: made.id },
        body: { revision: made.revision, query: world.table("customers") },
      });
      held.release();
      const answer = await renaming;
      // The query it sent is not the one it would write over: someone changed it.
      expect(answer.status).toBe(409);
      const after = await world.admin.ok(questionRoutes.get, { params: { id: made.id } });
      expect(after.query).toEqual(world.table("customers"));
      expect(changed.revision).toBe(after.revision);
      expect(after.resultColumns.map((column) => column.name)).toEqual(["id", "name"]);
    } finally {
      await world.server.stop();
    }
  });
});
