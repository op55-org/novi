import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { uploadedFiles } from "@novi/connectors";
import {
  meRoutes,
  resultRows,
  uploadRoutes as routes,
  runRoutes,
  UPLOAD_PART_BYTES,
} from "@novi/core";
import { expect, it, onTestFinished } from "vitest";
import { syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { part } from "../src/uploads/files.ts";
import { runResult } from "./support/sample-world.ts";
import { createTestServer } from "./support/server.ts";

it("takes a file at the default limit one chunk at a time and answers from its published copy", async () => {
  const scratch = join(import.meta.dirname, "../../../tmp");
  await mkdir(scratch, { recursive: true });
  const folder = await mkdtemp(join(scratch, "file-limit-"));
  onTestFinished(async () => {
    await rm(folder, { recursive: true, force: true });
  });
  const server = await createTestServer({
    engines: [syncedEngine(uploadedFiles())],
    env: { NOVI_SYNC_DIR: folder },
  });
  onTestFinished(async () => {
    await server.stop();
  });
  const admin = await server.setupAdmin();
  const size = server.services.config.uploads.fileBytes;
  const { id } = await admin.ok(routes.begin, { body: { size, fileName: "Stations.csv" } });
  const params = { id };
  const user = await loadUserSubject(
    server.services.db,
    (await admin.ok(meRoutes.get, {})).user.id,
    null,
  );
  if (!user) throw Error();
  const chunk = Buffer.alloc(65536);
  let held = 0,
    peak = 0,
    n = 0;
  for (let index = 0; index < size / UPLOAD_PART_BYTES; index++) {
    let remaining = UPLOAD_PART_BYTES;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (held !== 0) throw Error("Read ahead");
          if (!remaining) return controller.close();
          for (let j = 0; j < 65536; j += 64) {
            const line =
              n === 0
                ? "id,day,amount,office"
                : `${n},2026-03-${10 + (n % 20)},${((n % 3000) + 0.25).toFixed(2)},Station ${n % 31} regional service`;
            chunk.write(`${line.padEnd(63)}\n`, j);
            n++;
          }
          controller.enqueue(chunk);
          remaining -= chunk.length;
        },
      },
      { highWaterMark: 0 },
    );
    await part(
      server.services,
      user,
      id,
      index,
      { body, headers: new Headers({ "content-length": String(UPLOAD_PART_BYTES) }) },
      (bytes) => {
        held = bytes;
        peak = Math.max(peak, held);
      },
    );
  }
  await admin.ok(routes.finish, { params });
  const review = await admin.ok(routes.preview, { params, body: {} });
  await admin.ok(routes.confirm, { params, body: { token: review.token, name: "Stations" } });
  while (await server.services.jobs.runNext()) {}
  const saved = await admin.ok(routes.status, { params });
  const result = await runResult(admin, runRoutes.adHoc, {
    body: {
      query: {
        type: "structured",
        version: 1,
        datasourceId: saved.table?.source ?? "",
        source: { type: "table", table: "Stations", schema: null },
        stages: [{ limit: 10 }],
      },
    },
  });
  const [copy] = await server.services.db.select({ bytes: syncedCopies.bytes }).from(syncedCopies);
  expect(copy?.bytes).toBeGreaterThan(0);
  expect(review.values.length).toBeLessThanOrEqual(12);
  expect(peak).toBe(chunk.length);
  expect(review.reading.rows).toBe(size / 64 - 1);
  expect(resultRows(result)).toHaveLength(10);
}, 300000);
