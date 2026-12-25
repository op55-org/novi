import type { ResultSet } from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type StoredSettings,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  Visualization,
  VisualizationRegistryProvider,
  type VisualizationRendered,
  VisualizationSettings,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";
import { AppRoot, useBoxes } from "./harness.tsx";

/**
 * Settings stored at an older version of their visualization's settings
 * are drawn and edited as it reads them now, and stored at its version;
 * settings from a newer version are not drawn, and the table view stays.
 */

/** The bar chart at version 2: version 1 stored the value axis' title as `valueTitle`. */
const builtins = builtinVisualizations();
const bar = builtins.find((definition) => definition.id === "bar") as VisualizationDefinition;
const barAt2: VisualizationDefinition = {
  ...bar,
  id: "bar-2",
  load: async (): Promise<VisualizationImplementation> => ({
    ...(await bar.load()),
    settingsVersion: 2,
    upgrades: {
      1: {
        step: ({ valueTitle, ...rest }) =>
          valueTitle === undefined ? rest : { ...rest, yTitle: valueTitle },
        examples: [{ stored: { valueTitle: "Orders" }, upgraded: { yTitle: "Orders" } }],
      },
    },
  }),
};
const registry = createVisualizationRegistry([...builtins, barAt2]);

/** A page keeping a visualization's settings and their version, as a question does. */
function Page({
  result,
  start,
  version: startVersion,
  showTable,
  onRender,
}: {
  result: ResultSet;
  start: StoredSettings;
  version?: number;
  showTable?: boolean;
  onRender?: (rendered: VisualizationRendered) => void;
}) {
  const [stored, setStored] = useState({ settings: start, version: startVersion });
  return (
    <VisualizationRegistryProvider registry={registry}>
      <TooltipProvider>
        <div data-testid="drawing">
          <Visualization
            run={{ status: "done", result }}
            type="bar-2"
            settings={stored.settings}
            version={stored.version}
            showTable={showTable}
            onRender={onRender}
          />
        </div>
        <div data-testid="panel">
          <VisualizationSettings
            result={result}
            type="bar-2"
            settings={stored.settings}
            version={stored.version}
            onChange={(settings, version) => setStored({ settings, version })}
          />
        </div>
        <output data-testid="stored">{JSON.stringify(stored)}</output>
      </TooltipProvider>
    </VisualizationRegistryProvider>
  );
}

const storedNow = () => JSON.parse(screen.getByTestId("stored").textContent ?? "{}");
const drawnText = () => screen.getByTestId("drawing").textContent ?? "";

describe("settings of an older version", () => {
  useBoxes();

  it("are drawn and edited as the visualization reads them, and stored at its version", async () => {
    const onRender = vi.fn();
    render(
      <Page
        result={fixtures.ordersByStatus()}
        start={{ valueTitle: "Orders counted" }}
        onRender={onRender}
      />,
    );
    await waitFor(() => expect(onRender).toHaveBeenCalled());
    expect(drawnText()).toContain("Orders counted");
    // Marked as changed: it is stored, at its new key.
    const title = await screen.findByLabelText<HTMLInputElement>("Y axis title, changed");
    expect(title.value).toBe("Orders counted");
    const user = userEvent.setup();
    const x = await screen.findByLabelText("X axis title");
    await user.clear(x);
    await user.type(x, "State");
    // The title is written for the column the x axis draws, which stays chosen with it.
    expect(storedNow()).toEqual({
      settings: { yTitle: "Orders counted", x: "status", xTitle: "State" },
      version: 2,
    });
  });

  it("are kept as they were stored where an entry is dropped", async () => {
    render(<Page result={fixtures.ordersByStatus()} start={{ valueTitle: "Orders counted" }} />);
    const user = userEvent.setup();
    const goal = await screen.findByRole("spinbutton", { name: /^Goal line/ });
    await user.type(goal, "5");
    expect(storedNow()).toEqual({ settings: { yTitle: "Orders counted", goal: 5 }, version: 2 });
    await user.keyboard("{Escape}");
    expect(storedNow()).toEqual({ settings: { valueTitle: "Orders counted" } });
  });
});

describe("settings of a newer version", () => {
  useBoxes();
  const newer = { yTitle: "Orders", columns: { count: { title: "Counted" } } };

  it("are not drawn: the chart says a newer Novi made them, and shows its table", async () => {
    const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
    render(
      <Page result={fixtures.ordersByStatus()} start={newer} version={3} onRender={onRender} />,
    );
    expect(await screen.findByText("This chart was made by a newer version of Novi")).toBeTruthy();
    expect(onRender).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Show as table" }));
    await waitFor(() => expect(onRender.mock.calls.at(-1)?.[0].kind).toBe("grid"));
    // The table draws without settings it cannot read.
    expect(drawnText()).not.toContain("Counted");
    expect(drawnText()).toContain("Count");
  });

  it("leave the table view as it is, without them", async () => {
    const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
    render(
      <Page
        result={fixtures.ordersByStatus()}
        start={newer}
        version={3}
        showTable
        onRender={onRender}
      />,
    );
    await waitFor(() => expect(onRender.mock.calls.at(-1)?.[0].kind).toBe("grid"));
    expect(drawnText()).not.toContain("Counted");
  });

  it("are not offered for editing, and are kept as they are", async () => {
    render(<Page result={fixtures.ordersByStatus()} start={newer} version={3} />);
    expect(
      await screen.findByText(
        "These settings were made by a newer version of Novi. Update Novi to change them.",
      ),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Y axis title")).toBeNull();
    expect(storedNow()).toEqual({ settings: newer, version: 3 });
  });
});

describe("technical chart errors", () => {
  useBoxes();
  it.each(["load", "draw"])(
    "keeps %s diagnostics behind details for signed-in readers and off public pages",
    async (when) => {
      const raw = when === "load" ? "https://example.org/assets/pie.js" : "drawing exception";
      const broken = {
        ...bar,
        id: "broken",
        load: async () => {
          if (when === "load") throw Error(raw);
          return {
            ...(await bar.load()),
            build: () => {
              throw Error(raw);
            },
          };
        },
      };
      const registry = createVisualizationRegistry([...builtins, broken]);
      const shown = (
        <Visualization
          run={{ status: "done", result: fixtures.ordersByStatus() }}
          type={broken.id}
          settings={{}}
        />
      );
      const signed = render(<AppRoot visualizations={registry}>{shown}</AppRoot>);
      const alert = await screen.findByRole("alert");
      expect(alert.querySelector("details")?.textContent).toContain(raw);
      expect(alert.textContent?.split("Show details")[0]).not.toContain(raw);
      signed.unmount();
      render(
        <VisualizationRegistryProvider registry={registry}>{shown}</VisualizationRegistryProvider>,
      );
      const publicError = await screen.findByRole("alert");
      expect(publicError.textContent).not.toContain(raw);
      expect(publicError.querySelector("details")).toBeNull();
    },
  );
});
