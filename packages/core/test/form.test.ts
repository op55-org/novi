import { describe, expect, it } from "vitest";
import {
  canListChoices,
  type FormList,
  formChoicesSchema,
  formSpecSchema,
  offeredFormList,
} from "../src/index.ts";

const list: FormList = { list: "items", requires: ["address", "key"] };
const spec = formSpecSchema.parse({
  sections: [
    {
      controls: [
        { kind: "text", key: "address", label: "Address", default: "" },
        { kind: "toggle", key: "local", label: "Local", default: false },
        { kind: "secret", key: "key", label: "Key", visibleWhen: { key: "local", in: [false] } },
        {
          kind: "listed",
          key: "items",
          multiple: true,
          label: "Items",
          visibleWhen: { key: "local", in: [false] },
          ...list,
        },
      ],
    },
  ],
});
describe("the lists a form offers", () => {
  it("offers only declared lists on visible controls or the separate schema setting", () => {
    expect(offeredFormList(spec, "items", {})).toMatchObject(list);
    expect(offeredFormList(spec, "items", { local: true })).toBeUndefined();
    expect(offeredFormList(spec, "other", {})).toBeUndefined();
    const schemas = { list: "schemas", requires: ["address"] };
    expect(offeredFormList(spec, "schemas", {}, schemas)).toEqual(schemas);
  });
  it("needs only visible prerequisites, with defaults and untouched credentials", () => {
    const saved = { key: { set: true } };
    expect(canListChoices(spec, list, {}, saved)).toBe(false);
    expect(canListChoices(spec, list, { address: "host" })).toBe(false);
    expect(canListChoices(spec, list, { address: "host", local: true })).toBe(true);
    expect(canListChoices(spec, list, { address: "host" }, saved)).toBe(true);
    for (const key of [null, "", "  "])
      expect(canListChoices(spec, list, { address: "host", key }, saved)).toBe(false);
    expect(canListChoices(spec, list, { address: "", key: "entered" })).toBe(false);
    expect(canListChoices(spec, list, { address: "host", key: "entered" })).toBe(true);
  });
  it("never turns one suggestion into several lines or accepts an unbounded page", () => {
    for (const choices of [["one\ntwo"], ["a".repeat(513)], Array(101).fill("x")]) {
      expect(formChoicesSchema.safeParse({ choices, more: 0 }).success).toBe(false);
    }
    expect(formChoicesSchema.parse({ choices: ["<b>", " West "], more: null }).choices).toEqual([
      "<b>",
      " West ",
    ]);
  });
});
