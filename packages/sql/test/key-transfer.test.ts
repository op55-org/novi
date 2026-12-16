import { col, metadataFrom } from "@novi/core";
import { outputColumns, resolve, transferChecks } from "@novi/query";
import { expect } from "vitest";
import { compile } from "../src/index.ts";
import { CLICKHOUSE } from "./engines/clickhouse.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { forEachEngine } from "./engines.ts";
import { tableQuery } from "./fixtures.ts";
import { info } from "./text-columns.ts";

for (const [descriptor, guard, first] of [
  [SQLITE, "NOVI_KEY_TEXT", "A�"],
  [CLICKHOUSE, "isValidUTF8", "vA�"],
] as const) {
  forEachEngine(
    ({ engines, it }) => {
      it("checks just the requested key in the ordinary input statement", async () => {
        const { schema, dialect, types } = descriptor;
        const columns = ["code", "label"].map((name) => info(name, "string", types.text));
        const metadata = {
          ...metadataFrom([{ schema, name: "codes", displayName: "Codes", columns }]),
          keyTypes: dialect.keyTypes,
        };
        const resolved = resolve(
          tableQuery(descriptor.id, "codes", { fields: [col("code"), col("label")] }),
          metadata,
        );
        const outputs = outputColumns(resolved);
        expect(transferChecks(outputs, new Set(), metadata)).toBeUndefined();
        const read = (...keys: string[]) =>
          compile(resolved, dialect, {
            reportTimeZone: "UTC",
            weekStart: 1,
            transferChecks: transferChecks(outputs, new Set(keys), metadata),
          });
        const plain = read().request;
        const { request, decoding } = read("code");
        expect(plain.text).not.toContain(guard);
        expect(request.text.split(guard)).toHaveLength(2);
        expect(decoding[0]?.transferCheck).toBeTruthy();
        expect(decoding[1]?.transferCheck).toBeUndefined();
        for (const engine of engines) {
          await engine.create(
            "codes",
            [
              ["code", types.text],
              ["label", types.text],
            ],
            [["A�", "B�"]],
          );
          expect(await engine.raw(plain.text, plain.params, plain.kinds)).toEqual([["A�", "B�"]]);
          expect(await engine.raw(request.text, request.params, request.kinds)).toEqual([
            [first, "B�"],
          ]);
        }
      });
    },
    { of: [descriptor] },
  );
}
