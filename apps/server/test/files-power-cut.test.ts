import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSampleDatabase } from "@novi/connectors";
import { uploadRoutes as routes } from "@novi/core";
import { expect, it } from "vitest";
import { MARKER } from "../src/datasources/sync-folder.ts";
import { syncedCopies } from "../src/db/schema.ts";
import { Recording } from "./support/power-cut.ts";
import { uploadsServer } from "./support/uploads.ts";

/** What Novi writes beside the database and names in it, after a power cut. */

const { folder, people, begin, send, save } = uploadsServer();

it("is whole where its name is there: the folder's marker, an upload, a copy's description, the sample", async () => {
  const { server, admin } = people();
  const base = await mkdtemp(join(tmpdir(), "novi-files-"));
  const recording = await Recording.of(folder, base);
  /** What a file holds after a cut now that left its name, and nothing of it that was not synced. */
  const left = (path: string) =>
    recording.cut(recording.events.length, "names", Math.random).get(path)?.toString();
  try {
    const text = "region,n\nNorth,1\n";
    const { id } = await begin(text.length);
    expect(JSON.parse(left(MARKER) ?? "")).toMatchObject({ version: 2 });
    await send(id, text);
    expect(left(`uploads/${id}/0`)).toBe(text);
    await createSampleDatabase(join(folder, "sample.sqlite"));
    // Its engine writes it, in a process of its own: here is seen that it was synced before its name.
    const { events } = recording;
    const named = events.findIndex((each) => each.kind === "name" && each.path === "sample.sqlite");
    const name = events[named];
    const isSynced = events
      .slice(0, named)
      .some((each) => each.kind === "synced" && name?.kind === "name" && each.of === name.of);
    expect(isSynced).toBe(true);
    await admin.ok(routes.finish, { params: { id } });
    expect(left(`uploads/${id}/data`)).toBe(text);
    await save(id, "Sales");
    const [copy] = await server.services.db.select().from(syncedCopies);
    expect(JSON.parse(left(`${copy?.datasourceId}/${copy?.file}.json`) ?? "")).toBeDefined();
  } finally {
    recording.stop();
    await rm(base, { recursive: true, force: true });
  }
});
