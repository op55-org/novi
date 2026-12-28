import {
  type ContentPermissions,
  type DataPermissions,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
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
