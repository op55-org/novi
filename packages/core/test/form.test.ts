import { describe, expect, it } from "vitest";
import {
  canListChoices,
  type FormList,
  formChoicesSchema,
  formSpecSchema,
  listedRows,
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

describe("entering names on a form", () => {
  it("reads several names using the control's separators and spelling rules", () => {
    const names = { multiple: true, commas: true };
    const text = " Shop , Events\r\nShop\rshop,   ";
    expect(listedRows(names, text, ["Events"]).map((row) => row.name)).toEqual(["Shop", "shop"]);
    expect(listedRows({ ...names, ignoreCase: true }, text, ["SHOP"])).toEqual([
      { name: "Events", detail: "" },
    ]);
    expect(listedRows({ multiple: true }, " sales,west \n:ops\n  \n")).toEqual([
      { name: " sales,west ", detail: "" },
      { name: ":ops", detail: "" },
      { name: "  ", detail: "" },
    ]);
    expect(listedRows({ multiple: false }, " one,two ")).toEqual([
      { name: " one,two ", detail: "" },
    ]);
  });

  it("pairs each split once and keeps punctuation and blanks in the attribute", () => {
    const format = { multiple: true, detailLabel: "Attribute" };
    expect(
      listedRows(format, "Shop: type:kind\n Shop : other\nEvents:  x,y:z \nThird::code"),
    ).toEqual([
      { name: "Shop", detail: "type:kind" },
      { name: "Events", detail: " x,y:z " },
      { name: "Third", detail: ":code" },
    ]);
  });
});
