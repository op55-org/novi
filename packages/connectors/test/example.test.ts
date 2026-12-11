import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The example engine (`example/`) is written as a driver from outside this
 * package would be: it imports the package's entry point and `@novi/core`,
 * nothing else of Novi's, so what it is built from is what the entry point
 * supports (`src/driver-kit.ts`). The conformance suite runs on it
 * (`engines/example.ts`).
 */
describe("the example engine", () => {
  it("is built from the package's entry point alone", () => {
    const folder = new URL("./example/", import.meta.url);
    const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(new URL(file, folder), "utf8");
      const imported = [...text.matchAll(/\bfrom\s+"([^"]+)"|\bimport\s+"([^"]+)"/g)].map(
        (match) => match[1] ?? match[2],
      );
      expect(imported.length).toBeGreaterThan(0);
      for (const path of imported) {
        expect({ file, path }).toEqual({
          file,
          path: expect.stringMatching(
            /^(?:@novi\/core|\.\.\/\.\.\/src\/index\.ts|\.\/[\w-]+\.ts)$/,
          ),
        });
      }
    }
  });
});
