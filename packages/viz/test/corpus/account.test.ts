import { expect, it } from "vitest";
import { makeResult } from "../../src/fixtures.ts";
import { draw } from "../helpers.ts";
import { accountOf } from "./account.ts";

it("keeps distinct bar amounts apart even when their 32-bit digests agree", async () => {
  const bars = async (amounts: number[]) =>
    accountOf(
      await draw(
        "bar",
        makeResult(
          [
            { name: "name", baseType: "string" },
            { name: "amount", baseType: "float", kind: "aggregation", additive: true },
          ],
          amounts.map((amount, index) => [String(index), amount]),
        ),
      ),
    );
  expect(await bars([2141, 1940, 10000])).not.toEqual(await bars([7089, 4336, 10000]));
});
