import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { writeSampleAhead } from "./sample.ts";

/**
 * Makes the sample the image ships, at `path`: nothing in the source is at
 * the name `sample.ts` looks for it by, and `pnpm build:server` has this
 * module make it. `now` is the day it is made, as in `createSampleDatabase`.
 */
export default async function makeSampleAhead(path: string, now = Date.now()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  writeSampleAhead(path, now);
}
