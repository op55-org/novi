// Real requests for apps/web/test/uploads.test.ts. Each side starts
// with one table named Places and no open file.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { syncedEngine } from "../apps/server/src/engines.ts";
import { createTestServer, ORIGIN } from "../apps/server/test/support/server.ts";
import { runRequests } from "../apps/web/test/requests.ts";
import { uploadedFiles } from "../packages/connectors/src/index.ts";
import {
  EVERYONE_GROUP_ID,
  publicLinkRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  uploadRoutes,
} from "../packages/core/src/index.ts";

const file = "City\nYork!";
const start = { fileName: "Rows.csv", size: Buffer.byteLength(file) };
const table = { revision: 1, impact: "$impact" };
const write = { name: "pLaces", token: "$token" };
const step = (key, options = {}) => {
  const { method, path } = uploadRoutes[key];
  return {
    method,
    path: path
      .replace(":id", path.includes("uploaded-tables") ? "$table" : "$draft")
      .replace(":part", "0"),
    actor: "sender",
    ...options,
  };
};
const rootPath = (key) => uploadRoutes.status.path.replace(":id", key);
const begin = step("begin", { body: start, capture: { $draft: "id" } });
const part = step("part", { bytes: file });
const finish = step("finish");
const preview = step("preview", { body: { header: true }, capture: { $token: "token" } });
const management = step("manage", { capture: { $impact: "impact" } });
const draft = [
  step("status"),
  part,
  finish,
  step("preview", { body: {} }),
  step("confirm", { body: write }),
  step("discard"),
];
const every = [
  step("options"),
  step("begin", { body: start }),
  ...draft,
  step("mine"),
  step("manage"),
  step("rename", { body: { revision: 2, name: "Third" } }),
  step("remove", { body: { ...table, revision: 2 } }),
  step("permissions"),
  step("grant", { body: { revision: 1, groupId: EVERYONE_GROUP_ID, allowed: true } }),
];

/** Capture statuses and error codes without persisting a database or session. */
export async function uploadRequests(root) {
  await mkdir(join(root, "tmp"), { recursive: true });
  const folder = await mkdtemp(join(root, "tmp", "record-uploads-"));
  const server = await createTestServer({
    engines: [syncedEngine(uploadedFiles())],
    env: { NOVI_SYNC_DIR: folder },
  });
  try {
    const admin = await server.setupAdmin();
    const sender = await server.addUser(admin, { name: "Sender", email: "sender@example.com" });
    const peer = await server.addUser(admin, { name: "Peer", email: "peer@example.com" });
    let allowed;
    async function grant(value) {
      if (value === allowed) return;
      const { revision } = await admin.ok(uploadRoutes.permissions, {});
      await admin.ok(uploadRoutes.grant, {
        body: { revision, groupId: EVERYONE_GROUP_ID, allowed: value },
      });
      allowed = value;
    }
    const send = async (actor, path, init) => {
      await grant(actor !== "revoked");
      const cookie = (actor === "admin" ? admin : actor === "peer" ? peer : sender).cookie;
      const headers = {
        origin: ORIGIN,
        "x-novi-request": "1",
        cookie,
        ...(init.body instanceof Blob
          ? { "content-type": "application/octet-stream", "content-length": String(init.body.size) }
          : { "content-type": "application/json" }),
      };
      return server.app.request(path, { ...init, headers });
    };
    await runRequests(
      [begin, part, finish, preview, step("confirm", { body: { ...write, name: "Places" } })],
      send,
    );
    while (await server.services.jobs.runNext()) {}
    const { tables } = await sender.ok(uploadRoutes.mine, { query: {} });
    const uploads = await runRequests(
      [
        step("permissions", { actor: "admin" }),
        ...["$a", "$b", "$c"].map((key) => ({ ...begin, capture: { [key]: "id" } })),
        step("begin", { body: start }),
        step("discard", { path: rootPath("$b") }),
        step("status", { path: rootPath("$a") }),
        step("status", { path: rootPath("$c") }),
        begin,
        step("discard"),
        ...["$a", "$c"].map((key) => step("discard", { path: rootPath(key) })),
        management,
        step("begin", {
          body: { ...start, target: { id: "$table", mode: "replace", revision: 0 } },
        }),
        begin,
        finish,
        part,
        finish,
        finish,
        preview,
        step("confirm", { body: write }),
        ...draft.map((s) => ({ ...s, actor: "peer" })),
        step("status"),
        step("discard"),
        step("status"),
        step("rename", { body: { revision: 1, name: "Cities" } }),
        step("remove", { body: table }),
        management,
        begin,
        part,
        finish,
        preview,
        ...every.map((s) => ({ ...s, actor: "revoked" })),
        step("status"),
        step("confirm", { body: { name: "More", token: "$token" } }),
        step("confirm", { body: { name: "More", token: "$token" } }),
        step("discard"),
        step("status"),
      ],
      send,
      { $table: tables[0].id },
    );
    while (await server.services.jobs.runNext()) {}
    return { uploads, reviews: await publicReviews(admin) };
  } finally {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  }
}

// Reuse this installation's uploaded source for real SQL observations.
// Only the supplied values and statuses travel to the web tests.
async function publicReviews(admin) {
  const policy = await admin.ok(publicLinkRoutes.settings, {});
  await admin.ok(publicLinkRoutes.configure, { body: { ...policy, enabled: true } });
  const { source } = await admin.ok(uploadRoutes.permissions, {});
  const { id } = await admin.ok(questionRoutes.create, {
    body: {
      name: "Monthly orders",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: source,
        text: "select {{region}} as region",
        tags: [{ name: "region", type: "text", kind: "value", required: true }],
      },
    },
  });
  const target = { kind: "question", id };
  const requests = [];
  for (const values of [
    {},
    { region: [] },
    { region: "  " },
    { region: "North", extra: "South" },
    { region: "North" },
  ]) {
    const reviewValues = { [id]: values };
    const { status, body } = await admin.call(publicLinkRoutes.preview, {
      body: { ...target, reviewValues },
    });
    const entry = { values, status };
    if (status === 200) {
      const { revision, seal } = body;
      const edit = await admin.ok(questionRoutes.update, {
        params: { id },
        body: { revision, description: "Regions" },
      });
      await admin.ok(questionRoutes.update, {
        params: { id },
        body: { revision: edit.revision, description: null },
      });
      const published = await admin.call(publicLinkRoutes.make, {
        body: {
          target,
          seal,
          revision,
          reviewValues,
          ends: null,
          label: "Review",
          lifetime: 60,
        },
      });
      entry.afterRevert = published.status;
    }
    requests.push(entry);
  }
  return requests;
}
