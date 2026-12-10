import { displayOf } from "herceg/fields";
import { describe, expect, it } from "vitest";
import { WRITTEN_IN_FULL } from "../src/charts/common.ts";
import { random } from "../src/fixtures.ts";

describe("a value written in full", () => {
  it("is written as Herceg writes a number with no format of its own", () => {
    const own = displayOf([], { field: "v", kind: "number" });
    const full = displayOf([{ match: "v", format: WRITTEN_IN_FULL }], {
      field: "v",
      kind: "number",
    });
    const next = random(11);
    const values = [0, -0, 1, 10, 0.1 + 0.2, 999.995, 0.0009995, 48_210.4567, 1e21, 1e-21];
    for (let i = 0; i < 20_000; i++)
      values.push((next() - 0.5) * 10 ** Math.floor(next() * 24 - 12));
    const differ = values.filter((value) => own.text(value) !== full.text(value));
    expect(differ).toEqual([]);
  });
});
