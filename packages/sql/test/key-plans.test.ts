import type { BaseType } from "@novi/core";
import { keyMatch } from "@novi/query";
import { expect } from "vitest";
import { isLacking } from "./engines/descriptor.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { forEachEngine } from "./engines.ts";
import { nativeTable } from "./fixtures.ts";
import { lookup } from "./key-lookup.ts";

// One indexed target with the matching rows at the start also lets a
// merge join stop early. A hash join instead reads the entire target.
forEachEngine(
  ({ descriptor: d, engines, it }) => {
    const plan = d.keys.index;
    if (!plan) return;
    it("uses the target index for an exact lookup and keeps an ordered bulk join", async () => {
      for (const engine of engines) {
        if (isLacking(d.sequence)) throw Error(d.sequence.lacking);
        const cases: [BaseType, string, BaseType?, string?, ((n: string) => string)?][] = [
          ["string", d.types.text],
          ["integer", d.types.bigint],
        ];
        if (d.keys.doubles) cases.push(["float", d.types.double]);
        if (!isLacking(d.decimals) && !d.decimals.inexact) {
          const decimal = d.decimals.type(22, 2);
          cases.push(["decimal", decimal]);
          if (d.keys.numbers === "exact")
            cases.push(
              ["decimal", decimal, "integer", d.types.bigint],
              ["integer", d.types.bigint, "decimal", decimal],
            );
        }
        for (const [base, type, generate] of d.keys.probes ?? []) {
          if (!d.keys.refused?.includes(base)) cases.push([base, type, base, type, generate]);
        }
        const refs = nativeTable(engine, "refs"),
          targets = nativeTable(engine, "targets");
        for (const [base, type, targetBase = base, targetType = type, generate] of cases) {
          const column = { baseType: base, databaseType: type };
          expect(
            keyMatch(
              column,
              { baseType: targetBase, databaseType: targetType },
              engine.dialect.keyTypes,
            ),
            type,
          ).toBeDefined();
          await engine.create(
            "refs",
            [
              ["id", d.types.integer],
              ["ref", type],
            ],
            [],
          );
          await engine.create(
            "targets",
            [
              ["label", d.types.integer],
              ["code", targetType],
            ],
            [],
          );
          const insert = async (table: string, count: number) => {
            if (isLacking(d.sequence)) throw Error(d.sequence.lacking);
            const seq = d.sequence(1, count);
            const code = generate
              ? generate(seq.n)
              : base === "string"
                ? d.asText(`(${seq.n}+1000000)`)
                : seq.n;
            await engine.raw(
              `INSERT INTO ${table} ${seq.with ?? ""} SELECT ${seq.n},${code} FROM ${seq.from}`,
              [],
            );
            await engine.raw(`${plan.analyze} ${table}`, []);
          };
          await insert(targets, plan.merge && !generate ? 200000 : 20000);
          await engine.raw(`CREATE UNIQUE INDEX ix_key ON ${targets} (code)`, []);
          await insert(refs, 1);
          const request = lookup(engine, base, type, false, { base: targetBase, type: targetType });
          const explain = async () =>
            (await engine.raw(`${plan.explain} ${request.text}`, request.params)).flat().join(" ");
          expect.soft(await explain(), request.text).toMatch(plan.read);
          if (plan.merge && !generate) {
            await insert(refs, 19999);
            const bulk = await explain();
            if (base === targetBase) {
              expect.soft(bulk, request.text).toMatch(plan.read);
              expect.soft(bulk, request.text).toContain("Merge");
            } else {
              // With a conversion on one side, the guard should check
              // matches, not run for every row of the larger input.
              expect.soft(bulk, request.text).toMatch(/Join Filter: .*pg_typeof/);
            }
          }
          await engine.raw(`DROP TABLE ${refs}`, []);
          await engine.raw(`DROP TABLE ${targets}`, []);
        }
      }
    }, 60000);
  },
  { of: DESCRIPTORS.filter((d) => d.keys.index) },
);
