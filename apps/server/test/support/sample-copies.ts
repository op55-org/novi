import { afterAll } from "vitest";
import { buildSampleWorld, type SampleWorld } from "./sample-world.ts";
import type { TestServer, TestServerOptions } from "./server.ts";

/** The world a test file builds first, and what opens copies of it. */
let kept: Promise<{
  world: SampleWorld;
  open: Awaited<ReturnType<TestServer["copies"]>>;
}> | null = null;

afterAll(async () => {
  await (await kept)?.world.stop();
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
  }));
  const { world, open } = await kept;
  const server = await open(options);
  const clients = { ...world.clients };
  for (const [person, client] of Object.entries(world.clients)) {
    clients[person as keyof typeof clients] = client.at(server);
  }
  return { ...world, server, clients, stop: () => server.stop() };
}
