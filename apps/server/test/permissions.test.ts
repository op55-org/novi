import {
  type ContentPermissions,
  collectionRoutes,
  type DataPermissions,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  groupRoutes,
  missingFrom,
  permissionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Gate, openGatedDatabase } from "./support/gate.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * The permissions screens read grants with the revision a replace must send
 * back. Both are read as of one moment: a replace landing in the middle of
 * a read cannot pair old grants with the new revision, which would let the
 * next replace silently undo grants its author never saw.
 */

let server: TestServer;
let gate: Gate;
let admin: TestClient;
let sourceId: string;

beforeAll(async () => {
  const gated = await openGatedDatabase();
  gate = gated.gate;
  server = await createTestServer({ database: gated.database });
  admin = await server.setupAdmin();
  server.fake.password = "pw";
  sourceId = (
    await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Shop",
        engine: "fake",
        settings: { host: "h", database: "d", password: "pw" },
        access: "none",
      },
    })
  ).id;
});
afterAll(() => server.stop());

/**
 * Starts `read`, and if it reaches the statement `between` before it ends,
 * runs `change` whole there; returns what `read` answered.
 */
async function readAcross<T>(
  between: RegExp,
  read: () => Promise<T>,
  change: () => Promise<unknown>,
): Promise<T> {
  const held = gate.hold({ statement: between });
  const reading = read();
  const first = await Promise.race([held.reached.then(() => "held"), reading.then(() => "read")]);
  if (first === "held") await change();
  held.release();
  const answer = await reading;
  if (first === "read") await change();
  return answer;
}

describe("reading grants", () => {
  it("answers content grants with the revision they are at", async () => {
    const before = await admin.ok(permissionRoutes.content, {});
    const read = await readAcross<ContentPermissions>(
      /from "settings"/,
      () => admin.ok(permissionRoutes.content, {}),
      () =>
        admin.ok(permissionRoutes.replaceContent, {
          body: {
            revision: before.revision,
            grants: [
              { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "edit" },
            ],
          },
        }),
    );
    const after = await admin.ok(permissionRoutes.content, {});
    // Either all before the replace, or all after it.
    const moment = read.revision === before.revision ? before : after;
    expect(read.revision).toBe(moment.revision);
    expect(read.grants).toEqual(moment.grants);
  });

  it("answers data grants with the revision they are at", async () => {
    const before = await admin.ok(permissionRoutes.data, { params: { id: sourceId } });
    const read = await readAcross<DataPermissions>(
      /from "data_grants"/,
      () => admin.ok(permissionRoutes.data, { params: { id: sourceId } }),
      () =>
        admin.ok(permissionRoutes.replaceData, {
          params: { id: sourceId },
          body: {
            revision: before.revision,
            grants: [
              {
                groupId: EVERYONE_GROUP_ID,
                datasourceId: sourceId,
                scope: { kind: "source" },
                level: "view",
              },
            ],
          },
        }),
    );
    const after = await admin.ok(permissionRoutes.data, { params: { id: sourceId } });
    const moment = read.revision === before.revision ? before : after;
    expect(read.revision).toBe(moment.revision);
    expect(read.grants).toEqual(moment.grants);
  });
});

describe("replacing grants", () => {
  it("saves as many data grants as a request may hold, more than one statement takes", async () => {
    const { revision } = await admin.ok(permissionRoutes.data, { params: { id: sourceId } });
    const grants = Array.from({ length: 10_000 }, (_, n) => ({
      groupId: EVERYONE_GROUP_ID,
      datasourceId: sourceId,
      scope: { kind: "schema" as const, schema: `s${n}` },
      level: "view" as const,
    }));
    const saved = await admin.ok(permissionRoutes.replaceData, {
      params: { id: sourceId },
      body: { revision, grants },
    });
    expect(saved.grants).toHaveLength(grants.length);
  });
});

describe("grants whose group or collection is deleted", () => {
  const onSource = (groupId: string) =>
    ({ groupId, datasourceId: sourceId, scope: { kind: "source" }, level: "view" }) as const;
  const onRoot = (groupId: string) =>
    ({ groupId, collectionId: ROOT_COLLECTION_ID, level: "view" }) as const;
  const data = () => admin.ok(permissionRoutes.data, { params: { id: sourceId } });
  const replaceData = (body: Pick<DataPermissions, "revision" | "grants">) => ({
    params: { id: sourceId },
    body: { revision: body.revision, grants: body.grants },
  });

  const deleteForGood = async (id: string) => {
    const { revision } = await admin.ok(collectionRoutes.get, { params: { id } });
    await admin.ok(collectionRoutes.trash, { params: { id }, body: { revision } });
    const shown = await admin.ok(collectionRoutes.deletePreview, { params: { id } });
    const body = { revision: shown.revision, seal: shown.seal };
    await admin.ok(collectionRoutes.delete, { params: { id }, body });
  };

  it("raises the revision of what a deleted group's grants were on, so a save from before is a conflict", async () => {
    const { id } = await admin.ok(groupRoutes.create, { body: { name: "Temporary" } });
    const content = await admin.ok(permissionRoutes.content, {});
    const heldData = await admin.ok(
      permissionRoutes.replaceData,
      replaceData({ revision: (await data()).revision, grants: [onSource(id)] }),
    );
    const heldContent = await admin.ok(permissionRoutes.replaceContent, {
      body: { revision: content.revision, grants: [...content.grants, onRoot(id)] },
    });
    await admin.ok(groupRoutes.delete, { params: { id } });

    const after = await data();
    expect(after.grants).toEqual([]);
    expect(after.revision).toBeGreaterThan(heldData.revision);
    const contentAfter = await admin.ok(permissionRoutes.content, {});
    expect(contentAfter.grants).toEqual(content.grants);
    expect(contentAfter.revision).toBeGreaterThan(heldContent.revision);
    // Not that a grant names a group that is gone: whoever saves them never saw it go.
    await admin.fails(permissionRoutes.replaceData, replaceData(heldData), "conflict");
    await admin.fails(
      permissionRoutes.replaceContent,
      { body: { revision: heldContent.revision, grants: heldContent.grants } },
      "conflict",
    );
  });

  it("leaves the revisions alone where the group had no grant, and says which group is gone", async () => {
    const { id } = await admin.ok(groupRoutes.create, { body: { name: "Unused" } });
    const before = await data();
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(groupRoutes.delete, { params: { id } });
    expect((await data()).revision).toBe(before.revision);
    expect((await admin.ok(permissionRoutes.content, {})).revision).toBe(content.revision);

    const refused = await admin.fails(
      permissionRoutes.replaceData,
      replaceData({ revision: before.revision, grants: [onSource(id)] }),
      "invalid-request",
    );
    expect(missingFrom(refused.details)).toEqual({ groups: [id], collections: [] });
  });

  it("answers a save over a deleted collection's grant with the conflict, and names one that never had any", async () => {
    const make = (name: string) =>
      admin.ok(collectionRoutes.create, { body: { name, parentId: ROOT_COLLECTION_ID } });
    const granted = await make("Granted");
    const bare = await make("Bare");
    const on = (collectionId: string) => ({ ...onRoot(EVERYONE_GROUP_ID), collectionId });
    const content = await admin.ok(permissionRoutes.content, {});
    const held = await admin.ok(permissionRoutes.replaceContent, {
      body: { revision: content.revision, grants: [...content.grants, on(granted.id)] },
    });
    await deleteForGood(granted.id);
    await admin.fails(
      permissionRoutes.replaceContent,
      { body: { revision: held.revision, grants: held.grants } },
      "conflict",
    );

    const { revision, grants } = await admin.ok(permissionRoutes.content, {});
    await deleteForGood(bare.id);
    const refused = await admin.fails(
      permissionRoutes.replaceContent,
      { body: { revision, grants: [...grants, on(bare.id)] } },
      "invalid-request",
    );
    expect(missingFrom(refused.details)).toEqual({ groups: [], collections: [bare.id] });
  });
});
