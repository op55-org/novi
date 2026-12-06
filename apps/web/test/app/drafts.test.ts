import { describe, expect, it } from "vitest";
import { keepChangesSince, keepFieldChangesSince, keptValue } from "../../src/app/drafts.ts";

/**
 * What a form holds once its save is answered: the answer, with every part
 * changed since the save was sent still changed. The person, settings, and
 * permissions screens all take their answers this way.
 */

describe("keepFieldChangesSince", () => {
  it("keeps a field put back while the save was on its way, and takes the rest as saved", () => {
    const sent = { name: "Mia Novak", email: "Mia@Example.com", groups: ["a"] };
    const held = { name: "Mia Horvat", email: "Mia@Example.com", groups: ["a"] };
    // The server writes the email in lower case.
    const saved = { name: "Mia Novak", email: "mia@example.com", groups: ["a"] };
    expect(keepFieldChangesSince(sent, held, saved)).toEqual({
      name: "Mia Horvat",
      email: "mia@example.com",
      groups: ["a"],
    });
  });

  it("compares lists and objects by what they hold", () => {
    const sent = { groups: ["a", "b"], attributes: { region: "EMEA", team: "North" } };
    const held = { groups: ["a", "b"], attributes: { team: "North", region: "EMEA" } };
    const saved = { groups: ["b", "a"], attributes: { region: "EMEA", team: "North" } };
    expect(keepFieldChangesSince(sent, held, saved)).toEqual(saved);
  });
});

describe("keepChangesSince", () => {
  it("keeps a grant changed, added, or removed since the save was sent", () => {
    const sent = new Map([
      ["analysts", "query"],
      ["support", "view"],
    ]);
    const held = new Map([
      ["analysts", "none"],
      ["finance", "view"],
    ]);
    const saved = new Map([
      ["analysts", "query"],
      ["support", "view"],
      ["sales", "view"],
    ]);
    expect([...keepChangesSince(sent, held, saved)].sort()).toEqual(
      [
        ["analysts", "none"],
        ["finance", "view"],
        ["sales", "view"],
      ].sort(),
    );
  });
});

describe("keptValue", () => {
  it("is what was held when it changed since it was sent, and what was saved otherwise", () => {
    expect(keptValue("a", "b", "c")).toBe("b");
    expect(keptValue("a", "a", "c")).toBe("c");
    expect(keptValue({ x: 1, y: 2 }, { y: 2, x: 1 }, { x: 3 })).toEqual({ x: 3 });
  });
});
