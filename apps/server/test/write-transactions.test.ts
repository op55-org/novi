import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every transaction the server writes in is made by `transaction`
 * (`db/transactions.ts`), which runs it again when the database gave it up
 * for another and answers "try again" past its tries. A transaction made
 * any other way is one of these, each for its reason; a new one is added
 * here with its own, or made through `transaction`.
 */
const MADE_ELSEWHERE: Record<string, readonly string[]> = {
  // The one place, and the database's own: migrations, and a pool's transaction itself.
  "src/db/transactions.ts": ["it is the place"],
  "src/db/database.ts": [
    "migrations run once, under the migration lock; the fence wraps every one",
    "a pool's transaction itself, on a connection it gives back: what `transaction` calls",
  ],
  // PGlite's own, with statements that are kept: what `transaction` calls in embedded mode.
  "src/db/kept-statements.ts": ["the embedded database's transaction itself"],
  // Reads at repeatable read, read only: of one moment, and never given up for another.
  "src/access/grants.ts": ["a read-only snapshot of grants"],
  "src/agents/settings.ts": ["a read-only snapshot of agents' settings"],
  "src/content/deletion.ts": ["a read-only account of what a deletion would take"],
  "src/identity/removal.ts": ["a read-only account of what removing a person would end"],
  "src/sharing/manage.ts": [
    "a read-only preview of a publication and the changes since its last version",
  ],
  "src/services/settings.ts": ["a read-only snapshot of instance settings"],
  "src/identity/requirement.ts": ["a read-only snapshot of sign-in settings"],
  "src/identity/sign-in-providers.ts": ["a read-only snapshot of what a provider's removal takes"],
  // Within the caller's transaction (a savepoint when the executor is one), reading only.
  "src/identity/admission.ts": ["reads within the executor it is given"],
  // What it writes, it also holds in this server's memory: given up, its catch decides what
  // is held, and the next balance writes it again.
  "src/pipeline/shares.ts": ["a balance changes what this server holds as it writes"],
};

const SRC = fileURLToPath(new URL("../src", import.meta.url));

async function sources(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sources(path)));
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
}

describe("write transactions", () => {
  it("are all made where a given-up one runs again, but for those that say why not", async () => {
    const direct = new Map<string, number>();
    for (const path of await sources(SRC)) {
      const text = await readFile(path, "utf8");
      const calls = text.match(/\.transaction\(/g)?.length ?? 0;
      if (calls > 0) direct.set(`src/${relative(SRC, path)}`, calls);
    }
    expect(Object.fromEntries([...direct].sort())).toEqual(
      Object.fromEntries(
        Object.entries(MADE_ELSEWHERE)
          .map(([path, reasons]) => [path, reasons.length])
          .sort(),
      ),
    );
  });
});
