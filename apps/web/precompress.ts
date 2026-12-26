import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";
import type { Plugin } from "vite";

/**
 * Compresses what a build writes, once, so the server sends a browser the
 * smallest form it takes without compressing anything as it answers
 * (`apps/server/src/http/web.ts`): beside each file of text, the same
 * file as `.br` (Brotli, which browsers take over HTTPS) and `.gz`.
 */

/** Text a page loads. Fonts and pictures are compressed already, and maps are for a debugger. */
const LOADED_TEXT = /\.(js|css|svg|json)$/;

/** A smaller file fits the first packets of an answer as it is. */
const LEAST_BYTES = 1400;

const brotli = promisify(brotliCompress);
const zip = promisify(gzip);

/** Writes the compressed forms of `names`, files under `dir`, beside each. */
export async function writeCompressed(dir: string, names: readonly string[]): Promise<void> {
  await Promise.all(
    names
      .filter((name) => LOADED_TEXT.test(name))
      .map(async (name) => {
        const path = join(dir, name);
        const bytes = await readFile(path);
        if (bytes.length < LEAST_BYTES) return;
        // Brotli's own default is its smallest output.
        const [br, gz] = await Promise.all([brotli(bytes), zip(bytes, { level: 9 })]);
        await Promise.all([writeFile(`${path}.br`, br), writeFile(`${path}.gz`, gz)]);
      }),
  );
}

/** The build step that writes them for every file of the bundle. */
export function precompress(): Plugin {
  return {
    name: "novi-precompress",
    apply: "build",
    async writeBundle({ dir }, bundle) {
      if (dir !== undefined) await writeCompressed(dir, Object.keys(bundle));
    },
  };
}
