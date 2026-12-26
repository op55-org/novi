import { describe, expect, it } from "vitest";
import { idSchema, newId } from "../src/index.ts";

describe("an id", () => {
  it("is read in any letters, and is one text after", () => {
    const id = newId();
    expect([id, id.toUpperCase()].map((written) => idSchema.parse(written))).toEqual([id, id]);
  });

  it("is a UUID and nothing else", () => {
    for (const other of ["", "orders", `${newId()} `, newId().slice(1), 7, null]) {
      expect(idSchema.safeParse(other).success).toBe(false);
    }
  });
});
