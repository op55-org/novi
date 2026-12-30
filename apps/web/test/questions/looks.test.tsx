import type { StructuredQuery } from "@novi/core";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";
import { answerChart, limitTo } from "./shop.tsx";

/**
 * How a question with a name reads and looks: its name over what it asks,
 * and one bar that says what its answer is drawn as, opens the others and
 * their settings, and shows its rows for a look that changes nothing.
 */

const ID = "0193b000-0000-7000-8000-00000000b201";

/** Count of orders by status, as its author left it to Novi to draw. */
function shop() {
  const api = new FakeQuestionApi();
  const byStatus: StructuredQuery = {
    ...ordersQuery(),
    stages: [
      {
        breakouts: [{ name: "status", expr: { type: "column", name: "status" } }],
        aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
      },
    ],
  };
  api.questions.set(ID, savedQuestion(ID, "Paid or not", byStatus));
  api.answer = () =>
    resultOf(
      [
        column("status", "Status", "breakout", "string"),
        column("count", "Count", "aggregation", "integer"),
      ],
      [
        ["Paid", 40],
        ["Shipped", 25],
      ],
    );
  return api;
}

/** Runs `work` in a window of a width, which the page's media queries read. */
async function atSize(width: number, work: () => Promise<void>) {
  const { happyDOM } = window as typeof window & {
    happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
  };
  happyDOM?.setViewport({ width, height: 844 });
  try {
    await work();
  } finally {
    cleanup();
    happyDOM?.setViewport({ width: 1024, height: 768 });
  }
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const asTable = () => button("Show as table");

describe("how an answer looks", () => {
  useBoxes(1200, 800);

  it("shows its rows for a look, which is no change of the question", async () => {
    openQuestion(shop(), `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    expect(asTable().getAttribute("aria-pressed")).toBe("false");
    await user.click(asTable());
    const answer = within(screen.getByRole("region", { name: "Answer" }));
    expect(await answer.findByRole("grid")).toBeDefined();
    expect(asTable().getAttribute("aria-pressed")).toBe("true");
    // What the question draws is still what it was.
    expect(button("Visualization: Automatic, Bar")).toBeDefined();
    expect(button("Undo")).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    await user.click(asTable());
    await answerChart();
  });

  it("shows the visualization chosen, and offers no table of a table", async () => {
    openQuestion(shop(), `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    await user.click(asTable());
    await user.click(button(/^Visualization:/));
    const list = within(screen.getByRole("complementary", { name: "Visualizations" }));
    await user.click(list.getByRole("button", { name: "Row" }));
    await answerChart();
    expect(asTable().getAttribute("aria-pressed")).toBe("false");
    await user.click(list.getByRole("button", { name: "Table" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Show as table" })).toBeNull());
    expect(button("Visualization: Table")).toBeDefined();
  });

  it("opens one panel at a time in one place, and gives its button the keyboard back", async () => {
    openQuestion(shop(), `/question/${ID}`);
    const user = userEvent.setup();
    const chart = await answerChart();
    const answer = within(screen.getByRole("region", { name: "Answer" }));
    for (const [name, panel, close] of [
      [/^Visualization:/, "Visualizations", "Close Visualization"],
      ["Settings", "Settings", "Close Settings"],
    ] as const) {
      await user.click(button(name));
      const [open, ...others] = answer.getAllByRole("complementary");
      expect(others).toEqual([]);
      expect(open?.getAttribute("aria-label")).toBe(panel);
      const after = chart.compareDocumentPosition(open as Node) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(after).not.toBe(0);
      if (panel === "Settings") {
        await user.click(button(close));
        expect(answer.queryByRole("complementary")).toBeNull();
        expect(document.activeElement).toBe(button(name));
      }
    }
  });

  it("floats a panel over the answer where there is no room beside it, and takes the keyboard there", async () => {
    await atSize(820, async () => {
      openQuestion(shop(), `/question/${ID}`);
      const user = userEvent.setup();
      const chart = await answerChart();
      const answer = within(screen.getByRole("region", { name: "Answer" }));
      const covered = () => chart.closest("[inert]") !== null;
      for (const [name, panel, close] of [
        [/^Visualization:/, "Visualizations", () => user.keyboard("{Escape}")],
        ["Settings", "Settings", () => user.click(button("Close Settings"))],
      ] as const) {
        expect(covered()).toBe(false);
        await user.click(button(name));
        expect(document.activeElement).toBe(answer.getByRole("complementary", { name: panel }));
        expect(covered()).toBe(true);
        await close();
        expect(answer.queryByRole("complementary")).toBeNull();
        expect(document.activeElement).toBe(button(name));
      }
      expect(covered()).toBe(false);
    });
  });

  it("keeps the keyboard from Cancel under a panel that floats over it", async () => {
    await atSize(820, async () => {
      const api = shop();
      openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      await answerChart();
      api.runsGate.close();
      await limitTo(user, 10);
      const cancel = await screen.findByRole("button", { name: "Cancel" });
      await user.click(button("Settings"));
      expect(cancel.closest("[inert]")).not.toBeNull();
      await user.keyboard("{Escape}");
      expect(cancel.closest("[inert]")).toBeNull();
      api.runsGate.release();
    });
  });

  it("covers nothing with a panel beside the answer, and leaves the keyboard where it is", async () => {
    await atSize(1200, async () => {
      openQuestion(shop(), `/question/${ID}`);
      const user = userEvent.setup();
      const chart = await answerChart();
      await user.click(button("Settings"));
      expect(document.activeElement).toBe(button("Settings"));
      expect(chart.closest("[inert]")).toBeNull();
      await user.keyboard("{Escape}");
      expect(screen.getByRole("complementary", { name: "Settings" })).toBeDefined();
    });
  });

  it.each([
    { width: 640, download: "Download", settings: "Settings" },
    { width: 639, download: "", settings: "Settings" },
    { width: 390, download: "", settings: "Settings" },
    { width: 360, download: "", settings: "" },
  ])("keeps the bar's names at $width px, where its words have no room", async (bar) => {
    await atSize(bar.width, async () => {
      openQuestion(shop(), `/question/${ID}`);
      await answerChart();
      expect(button("Download").textContent).toBe(bar.download);
      expect(button("Settings").textContent).toBe(bar.settings);
    });
  });

  /** What the bar says while no answer is on screen: the type chosen, or that Novi will choose. */
  const nothingShown = async (says: string) => {
    expect(await screen.findByRole("button", { name: says })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show as table" })).toBeNull();
  };

  it("names nothing it does not draw yet, before the first answer and once it is stopped", async () => {
    const api = shop();
    api.runsGate.close();
    openQuestion(api, `/question/${ID}`);
    await nothingShown("Visualization: Automatic");
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await screen.findByText("The run was stopped");
    await nothingShown("Visualization: Automatic");
    api.runsGate.release();
  });

  it("speaks of the run on screen, not of the answer before a failure", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    const answers = api.answer;
    api.answer = () => ({ code: "query-failed", message: "The database is away." });
    await limitTo(user, 10);
    await screen.findByText("The database is away.");
    await nothingShown("Visualization: Automatic");
    // One a person chose is still what they chose.
    await user.click(button("Visualization: Automatic"));
    const list = within(screen.getByRole("complementary", { name: "Visualizations" }));
    expect(list.getByRole("button", { name: /^Automatic/ }).textContent).toBe("Automatic");
    await user.click(list.getByRole("button", { name: "Row" }));
    await nothingShown("Visualization: Row");

    api.answer = answers;
    await user.click(button("Retry"));
    await answerChart();
    expect(asTable().getAttribute("aria-pressed")).toBe("false");
  });
});

describe("a question with a name", () => {
  useBoxes(1200, 800);

  it("has it as the title, over what it asks and nothing it does not", async () => {
    openQuestion(shop(), `/question/${ID}`);
    const user = userEvent.setup();
    const title = await screen.findByRole("heading", { level: 1 });
    expect(within(title).getByRole("textbox", { name: "Question name" })).toHaveProperty(
      "value",
      "Paid or not",
    );
    expect(await screen.findByRole("button", { name: "Grouping: Status" })).toBeDefined();
    const adding = screen.getAllByRole("button", { name: /^Add/ });
    expect(adding.map((each) => each.getAttribute("aria-label"))).toEqual(["Add to the question"]);
    await user.click(button("Add to the question"));
    const offers = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(offers).toEqual(expect.arrayContaining(["Filter", "Summary", "Grouping"]));
  });
});
