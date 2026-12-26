import { afterAll, expect } from "vitest";
import { buildSampleWorld, type SampleWorld } from "./sample-world.ts";
import type { TestServer, TestServerOptions } from "./server.ts";

/** The world a test file builds first, what opens copies of it, and its sample file as it was then. */
let kept: Promise<{
  world: SampleWorld;
  open: Awaited<ReturnType<TestServer["copies"]>>;
  written: unknown;
}> | null = null;

/** A value that SQLite changes each time another connection writes to the sample file. */
const writtenTo = (world: SampleWorld) =>
  world.sample.prepare("PRAGMA data_version").get()?.data_version;

afterAll(async () => {
  if (kept === null) return;
  const { world, written } = await kept;
  const now = writtenTo(world);
  await world.stop();
  // Else what a test finds depends on which ran before it.
  expect(
    now,
    "A test changed the sample file that this file's other worlds read: give it a world of its own (buildSampleWorld).",
  ).toBe(written);
});

/**
 * A sample world of a test's own (`buildSampleWorld`), for a file whose
 * tests need several: the file builds one, and each is a server and people
 * of its own over a copy of its database, reading the same sample file.
 * Building one takes some 2 s, and opening a copy a tenth of one. A test
 * that changes the sample file builds a world itself.
 */
export async function sampleWorld(
  options: Pick<TestServerOptions, "runLimits" | "tools"> = {},
): Promise<SampleWorld> {
  kept ??= buildSampleWorld().then(async (world) => ({
    world,
    open: await world.server.copies(),
    written: writtenTo(world),
  }));
  const { world, open } = await kept;
  const server = await open(options);
  const clients = { ...world.clients };
  for (const [person, client] of Object.entries(world.clients)) {
    clients[person as keyof typeof clients] = client.at(server);
  }
  return { ...world, server, clients, stop: () => server.stop() };
}
