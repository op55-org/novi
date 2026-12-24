import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/index.ts";

describe("canonicalJson", () => {
  it("writes the same text whatever order an object's keys are in, at every depth", () => {
    const text = '{"B":1,"a":[{"x":null,"y":"é"},2],"b":{"c":true,"d":0.5}}';
    expect(canonicalJson({ b: { d: 0.5, c: true }, a: [{ y: "é", x: null }, 2], B: 1 })).toBe(text);
    expect(canonicalJson(JSON.parse(text))).toBe(text);
  });

  it("keeps an array's order, and leaves out a property that is undefined", () => {
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
    expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');
  });

  it("writes nothing for a value JSON has none for as null", () => {
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson([undefined])).toBe("[null]");
  });
});
