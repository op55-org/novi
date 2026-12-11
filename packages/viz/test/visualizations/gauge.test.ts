import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import type { Drawn } from "../../src/index.ts";
import { gauge } from "../../src/visualizations/gauge/definition.ts";
import { specOf } from "../accounting.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";
import { faultsOf } from "../every.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(gauge, {
  fits: fixtures.totalRevenue,
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { value: "sum_total", min: 0, max: 2_000_000 },
  resolvesTo: { value: "sum_total", min: 0, max: 2_000_000 },
  gone: { value: GONE },
});

describe("a gauge of no rows", () => {
  it("hands Herceg no row and draws its dial empty", async () => {
    const implementation = await gauge.load();
    const none = fixtures.makeResult(
      [{ name: "score", displayName: "Score", baseType: "integer", kind: "aggregation" }],
      [],
    );
    expect(faultsOf(implementation, "gauge", none, {})).toEqual([]);
    const drawn = await draw("gauge", none, { min: 0, max: 100 });
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.drawing.marks.gauge?.table.length).toBe(0);
    expect(render(drawn.drawing, none, drawn.settings)).toContain(">–<");
  });
});

describe("a gauge's bands", () => {
  const score = () =>
    fixtures.makeResult(
      [{ name: "score", displayName: "Score", baseType: "integer", kind: "aggregation" }],
      [[25]],
    );
  const bandsOf = (drawn: Drawn) =>
    drawn.drawing.kind === "chart" ? specOf(drawn.drawing.options.marks[0])?.bands : undefined;

  it("puts bands saved out of order in order, which changes nothing each covers", async () => {
    const drawn = await draw("gauge", score(), {
      min: 0,
      max: 100,
      bands: [
        { to: 80, color: "#2e9e5b" },
        { to: 40, color: "#e0464f" },
      ],
    });
    // Red to 40, green from there to 80: both drawn, nothing said.
    expect(bandsOf(drawn)).toEqual([
      { to: 40, color: "#e0464f" },
      { to: 80, color: "#2e9e5b" },
    ]);
    expect(drawn.issues).toEqual([]);
    expect(drawn.notices).toEqual([]);
  });

  it("draws a band past the dial's end to the end, and says which cover no part of it", async () => {
    const drawn = await draw("gauge", score(), {
      min: 0,
      max: 100,
      // Two ends at 40, one below the start, one past a band reaching the end, one with no end.
      bands: [{ to: 40 }, { to: 40 }, { to: -5 }, { to: 150 }, { to: 200 }, { color: "#e0464f" }],
    });
    expect(bandsOf(drawn)).toEqual([{ to: 40 }, { to: 100 }]);
    expect(drawn.notices.map((notice) => notice.text)).toEqual([
      "Bands could not be used as saved; 4 bands cover no part of the dial and are not shown.",
    ]);
  });

  it("says a band's color it cannot use, and draws the band in its automatic color", async () => {
    const drawn = await draw("gauge", score(), {
      min: 0,
      max: 100,
      bands: [{ to: 50, color: "green" }, { to: 100 }],
    });
    expect(bandsOf(drawn)).toEqual([{ to: 50 }, { to: 100 }]);
    expect(drawn.notices.map((notice) => notice.text)).toEqual([
      "Bands could not be used as saved; a band's color cannot be used, and the automatic one is shown.",
    ]);
  });
});
