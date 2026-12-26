import { existsSync, rmSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { questionRoutes, runRoutes } from "@novi/core";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  buildSampleWorld,
  rawRequest,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

// Observe real temporary files without listing the system's shared directory.
const held = vi.hoisted(() => ({
  path: "",
  file: null as FileHandle | null,
  full: false,
  failUnlink: false,
  bytes: 0,
  closed: null as Promise<void> | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async unlink(path: Parameters<typeof fs.unlink>[0]) {
      if (held.failUnlink && path === held.path) {
        held.failUnlink = false;
        throw Object.assign(new Error("still open"), { code: "EBUSY" });
      }
      return fs.unlink(path);
    },
    async open(...args: Parameters<typeof fs.open>) {
      const file = await fs.open(...args);
      const path = String(args[0]);
      if (basename(path).startsWith("novi-download-")) {
        held.path = path;
        held.file = file;
        held.closed = null;
        held.bytes = 0;
        const write = file.writeFile.bind(file);
        const close = file.close.bind(file);
        file.close = () => {
          held.closed = close();
          return held.closed;
        };
        file.writeFile = async (data, options) => {
          if (held.full) throw Object.assign(new Error("full disk"), { code: "ENOSPC" });
          await write(data, options);
          held.bytes = (await file.stat()).size;
        };
      }
      return file;
    },
  };
});

let world: SampleWorld;
let small: string;
let large: string;
let stopped = false;
beforeAll(async () => {
  world = await buildSampleWorld();
  const { admin } = world.clients;
  async function report(text: string) {
    const collectionId = world.ids.shared;
    const { id } = await admin.ok(questionRoutes.create, {
      body: { collectionId, name: "SQL", query: world.native(text) },
    });
    await runResult(admin, runRoutes.question, { params: { id }, body: {} });
    const saved = await admin.ok(questionRoutes.create, {
      body: {
        collectionId,
        name: "Checked",
        query: {
          ...world.table("orders"),
          source: { type: "question", questionId: id },
          stages: [{}],
        },
      },
    });
    return saved.id;
  }
  small = await report("SELECT 42 AS amount");
  large = await report(
    "SELECT 'activity secret' || printf('%0256d', id) AS entry FROM orders LIMIT 3000",
  );
}, 120_000);
afterAll(async () => {
  if (!stopped) await world?.stop();
});
beforeEach(() => {
  Object.assign(held, {
    path: "",
    file: null,
    full: false,
    failUnlink: false,
    bytes: 0,
    closed: null,
  });
});

const download = (id: string) =>
  rawRequest(world.server, world.clients.admin, runRoutes.downloadQuestion, {
    params: { id },
    body: { revision: 1, format: "csv" },
  });
async function gone() {
  expect(held.file).not.toBeNull();
  expect(held.closed).not.toBeNull();
  await held.closed;
  expect(held.file?.fd).toBe(-1);
  expect(existsSync(held.path)).toBe(false);
}

it("bounds the sealed bytes, including overhead, before writing or sending the file", async () => {
  const limits = world.server.services.pipeline.limits;
  const old = limits.downloadMaxBytes;
  try {
    expect((await (await download(small)).text()).trim()).toBe("amount\r\n42");
    await gone();
    const size = held.bytes;
    expect(size).toBeGreaterThan(2);
    limits.downloadMaxBytes = size;
    expect((await (await download(small)).text()).trim()).toBe("amount\r\n42");
    await gone();
    limits.downloadMaxBytes = size - 1;
    const response = await download(small);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "query-too-large", message: expect.stringContaining(`${size - 1} bytes`) },
    });
    expect(held.bytes).toBe(0);
    await gone();
  } finally {
    limits.downloadMaxBytes = old;
  }
});

it("removes the empty entry after close when the first unlink fails", async () => {
  held.failUnlink = true;
  try {
    const response = await download(small);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "unavailable" } });
    expect(held.bytes).toBe(0);
    await gone();
  } finally {
    if (held.path) rmSync(held.path, { force: true });
  }
});

it("reports a full temporary disk before any CSV bytes leave", async () => {
  held.full = true;
  const response = await download(small);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: {
      code: "unavailable",
      message: expect.stringMatching(/smaller download.*temporary storage/),
    },
  });
  await gone();
});

it("counts every batch already held against the same file limit", async () => {
  const limits = world.server.services.pipeline.limits;
  const old = limits.downloadMaxBytes;
  try {
    await (await download(large)).arrayBuffer();
    await gone();
    const size = held.bytes;
    limits.downloadMaxBytes = size - 1;
    const response = await download(large);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "query-too-large", message: expect.stringContaining(`${size - 1} bytes`) },
    });
    expect(held.bytes).toBeGreaterThan(0);
    expect(held.bytes).toBeLessThan(size);
    await gone();
  } finally {
    limits.downloadMaxBytes = old;
  }
});

it("closes the file if the description after execution changes", async () => {
  const lease = await world.server.services.connections.lease(world.ids.source);
  const real = lease.connection.run.bind(lease.connection);
  let count = 0;
  const spy = vi.spyOn(lease.connection, "run").mockImplementation(async (req, opts) => {
    const handle = await real(req, opts);
    if (++count === 3)
      return { ...handle, columns: handle.columns.map((c) => ({ ...c, name: "other" })) };
    return handle;
  });
  try {
    const response = await download(small);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid-query", message: expect.stringContaining("changed while") },
    });
    expect(held.bytes).toBeGreaterThan(0);
    await gone();
  } finally {
    spy.mockRestore();
    lease.release();
  }
});

async function reading() {
  const response = await download(large);
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  if (!reader) throw Error("No download");
  await reader.read();
  const row = await reader.read();
  expect(new TextDecoder().decode(row.value)).toContain("activity secret");
  const file = held.file;
  if (!file) throw Error("Missing checked file");
  expect(dirname(held.path)).toBe(tmpdir());
  expect(existsSync(held.path)).toBe(false);
  const stat = await file.stat();
  expect(stat.nlink).toBe(0);
  expect(stat.mode & 0o777).toBe(0o600);
  const sealed = Buffer.alloc(4096);
  await file.read(sealed, 0, sealed.length, 0);
  expect(sealed.includes("activity secret")).toBe(false);
  return reader;
}
it("unlinks and seals the file and closes it when the reader leaves midway", async () => {
  const reader = await reading();
  await reader.cancel();
  await gone();
});

it("closes a paused reader's file when the server stops", async () => {
  const reader = await reading();
  const closing = world.stop();
  stopped = true;
  try {
    await Promise.resolve();
    expect(held.closed).not.toBeNull();
    await gone();
    await expect(reader.read()).rejects.toMatchObject({ code: "query-cancelled" });
  } finally {
    await reader.cancel().catch(() => undefined);
    await closing;
  }
});
