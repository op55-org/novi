import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { sample } from "../../src/features/dev/visualizationSamples.ts";
import { Visualization } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/** A network drawn in the test's box, and what it leaves of a touch to the page. */
async function networkTouch() {
  const result = sample("items-between-shops")?.result();
  if (result === undefined) throw new Error("No sample of links.");
  const onRender = vi.fn();
  const { container } = renderWithRegistry(
    <Visualization
      run={{ status: "done", result }}
      type="network"
      settings={{}}
      label="Sample"
      onRender={onRender}
    />,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  const figure = container.querySelector<HTMLElement>("[role=figure]");
  if (figure === null) throw new Error("No chart was drawn.");
  // Set once the chart's interaction has loaded, after its first frame.
  return () => figure.style.touchAction;
}

/** One finger scrolls the page past a network, in a card and opened large; only two are the chart's. */
describe("a finger's drag over a network", () => {
  describe("in a card", () => {
    useBoxes(640, 320);
    it("is the page's", async () => {
      const touch = await networkTouch();
      await waitFor(() => expect(touch()).toBe("pan-x pan-y"));
    });
  });

  describe("opened large", () => {
    useBoxes(960, 640);
    it("is the page's", async () => {
      const touch = await networkTouch();
      await waitFor(() => expect(touch()).toBe("pan-x pan-y"));
    });
  });
});
