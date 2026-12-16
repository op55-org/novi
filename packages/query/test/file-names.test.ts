import { expect, it } from "vitest";
import { fileColumnNames } from "../src/index.ts";

it("reserves later labels and keeps repeated labels in their own sequence", () => {
  const labels = ["x", "x", "x_2", "x_3", "x", "x_2", "x_2_2", "__proto__", "__proto__"];
  expect(fileColumnNames(labels.map((displayName) => ({ displayName })))).toEqual([
    "x",
    "x_4",
    "x_2",
    "x_3",
    "x_5",
    "x_2_3",
    "x_2_2",
    "__proto__",
    "__proto___2",
  ]);
});
