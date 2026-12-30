import { type ChartDrawing, type Notice, toHercegTable } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, waitFor } from "@testing-library/react";
import { bar, type ChartError } from "herceg";
import { describe, expect, it, vi } from "vitest";
import { ChartView } from "../../src/features/visualization/drawing/ChartView.tsx";
import { useBoxes, useCanvases } from "./harness.tsx";

/** The codes of what Herceg told the chart's view, once the view has heard each. */
const heard = vi.hoisted((): string[] => []);

vi.mock("@herceg/react", async (original) => {
  const real = await original<typeof import("@herceg/react")>();
  return {
    ...real,
    Chart: ({ onError, ...props }: Parameters<typeof real.Chart>[0]) => (
      <real.Chart
        {...props}
        onError={(error: ChartError) => {
          onError?.(error);
          heard.push(error.code);
        }}
      />
    ),
  };
});

describe("a chart type whose bars stand over each other", () => {
  useBoxes();
  useCanvases();

  it("is drawn, with a notice, and not taken for one that failed", async () => {
    const result = fixtures.makeResult(
      [
        { name: "shop", baseType: "string" },
        { name: "sales", baseType: "integer", kind: "aggregation" },
      ],
      [
        ["Oslo", 4],
        ["Oslo", 7],
        ["Lund", 5],
      ],
    );
    const rows = toHercegTable(result);
    const drawing: ChartDrawing = {
      kind: "chart",
      options: { marks: [bar(rows, { id: "bars", x: "shop", y: "sales" })] },
      series: [],
      marks: { bars: { table: rows, dimensions: ["shop"], measures: ["sales"] } },
      truncated: false,
    };
    const failures: unknown[] = [];
    const notices = new Set<string>();
    render(
      <ChartView
        drawing={drawing}
        result={result}
        label="Sales"
        onClick={undefined}
        onRender={(said: Notice[] = []) => {
          for (const { text } of said) notices.add(text);
        }}
        onBaseMapFailure={() => {}}
        onFailure={(error) => failures.push(error)}
      />,
    );
    await waitFor(() => expect(heard).toEqual(["overlapping-rows"]));
    expect(failures).toEqual([]);
    expect([...notices]).toEqual(["1 row drawn over others at the same place."]);
  });
});
