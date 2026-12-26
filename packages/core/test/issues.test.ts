import { describe, expect, it } from "vitest";
import { isStorable, listedIssues, textProblems } from "../src/index.ts";

describe("what a refusal lists", () => {
  it("is each place by its path, in the part of the request it is in", () => {
    const problems = [
      { path: ["cards", 1, "text"], message: "Too long." },
      { path: [], message: "Not an object." },
    ];
    expect(listedIssues(problems, { within: "body" })).toEqual([
      { path: "body.cards.1.text", message: "Too long." },
      { path: "body", message: "Not an object." },
    ]);
    expect(listedIssues(problems, { whole: "(input)" }).map((issue) => issue.path)).toEqual([
      "cards.1.text",
      "(input)",
    ]);
  });

  it("is bounded in number and in length, and says what it cut", () => {
    const most = { path: ["k".repeat(494), "k".repeat(500)], message: "m".repeat(1_000) };
    const [exact] = listedIssues([most], { within: "body" });
    expect(exact?.path).toBe(`body.${most.path.join(".")}`);
    expect(exact?.path).toHaveLength(1_000);
    expect(exact?.message).toBe(most.message);

    const [over] = listedIssues([{ path: [...most.path, "x"], message: `${most.message}!` }], {
      within: "body",
    });
    expect(over?.path).toBe(`body.${most.path.join(".")}… (cut, 1,002 characters in full)`);
    expect(over?.message).toBe(`${most.message}… (cut, 1,001 characters in full)`);

    const long = { path: Array.from({ length: 512 }, () => "k".repeat(8_000)), message: "Bad." };
    const listed = listedIssues(Array.from({ length: 1_000 }, () => long));
    expect(listed).toHaveLength(20);
    expect(JSON.stringify(listed).length).toBeLessThan(25_000);
    expect(listed[0]?.path).toMatch(/^k{1000}… \(cut, 4,096,511 characters in full\)$/);
  });

  it("is cut between characters", () => {
    const [issue] = listedIssues([{ path: [`${"k".repeat(999)}😀`], message: "Bad." }]);
    expect(issue?.path).toBe(`${"k".repeat(999)}… (cut, 1,001 characters in full)`);
    expect(isStorable(issue?.path ?? "")).toBe(true);
  });

  it("stays small whatever was sent around text that cannot be saved", () => {
    const key = "k".repeat(4_000);
    const body = Array.from({ length: 50 }, () => {
      let deep: unknown = "a\0";
      for (let at = 0; at < 20; at++) deep = { [key]: deep };
      return deep;
    });
    expect(JSON.stringify(body).length).toBeGreaterThan(4_000_000);
    const listed = listedIssues(textProblems(body), { within: "body" });
    expect(listed).toHaveLength(20);
    expect(JSON.stringify(listed).length).toBeLessThan(30_000);
  });
});
