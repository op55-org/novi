import { sentence } from "@novi/query";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type FormEvent, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sentenceText } from "../src/features/questions/naming.ts";
import { VisualizationSettings } from "../src/features/visualization/index.ts";
import { NumberField } from "../src/ui/index.ts";
import { openApp } from "./admin/harness.tsx";
import { FakePeopleNovi } from "./admin/people/fake.ts";
import { grantsSent } from "./admin/people/helpers.ts";
import { metadata, renderSentence } from "./questions/fixtures.tsx";
import { renderWithRegistry, useBoxes } from "./visualization/harness.tsx";

/**
 * Where a number is needed, a field left empty says so, and nothing is
 * applied, added, or saved with the number that was there: not by Enter,
 * not by the button. Escape gives that number back.
 */

const NEEDED = "A number is needed.";

type User = ReturnType<typeof userEvent.setup>;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a number field that needs a number", () => {
  function setup(start: number) {
    const given: number[] = [];
    const submitted = vi.fn((event: FormEvent) => event.preventDefault());
    function Page() {
      const [value, setValue] = useState(start);
      return (
        <form onSubmit={submitted}>
          <NumberField
            aria-label="Amount"
            needed
            value={value}
            onValueChange={(next) => {
              given.push(next);
              setValue(next);
            }}
          />
          <button type="submit">Save</button>
          <output>{String(value)}</output>
        </form>
      );
    }
    render(<Page />);
    return {
      user: userEvent.setup(),
      field: screen.getByRole<HTMLInputElement>("spinbutton", { name: "Amount" }),
      given,
      submitted,
      held: () => screen.getByRole("status").textContent,
    };
  }

  it("says so once it is left empty, not on the way to another number", async () => {
    const { user, field, given } = setup(5);
    expect(field.getAttribute("aria-required")).toBe("true");
    await user.clear(field);
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(field, "7");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.clear(field);
    await user.tab();
    expect(field.value).toBe("");
    expect(screen.getByRole("alert").textContent).toBe(NEEDED);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(given).toEqual([7, 5]);
    await user.type(field, "8");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(given).toEqual([7, 5, 8]);
  });

  it("gives back the number from before the edit, not the last one on the way to nothing", async () => {
    const { user, field, held } = setup(30);
    await user.type(field, "{Backspace}");
    expect(held()).toBe("3");
    await user.type(field, "{Backspace}");
    expect(field.value).toBe("");
    expect(held()).toBe("30");
  });

  it("holds the form back, by Enter and by its button, until there is a number", async () => {
    const { user, field, submitted } = setup(5);
    await user.clear(field);
    await user.keyboard("{Enter}");
    expect(submitted).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(NEEDED);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(submitted).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    // Blanks are nothing too.
    await user.type(field, "  {Enter}");
    expect(submitted).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "6{Enter}");
    expect(submitted).toHaveBeenCalledOnce();
  });

  it("gives back what was there on Escape", async () => {
    const { user, field, held, submitted } = setup(5);
    await user.clear(field);
    await user.keyboard("{Enter}{Escape}");
    expect(field.value).toBe("5");
    expect(held()).toBe("5");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.keyboard("{Enter}");
    expect(submitted).toHaveBeenCalledOnce();
  });
});

/** Chooses the condition on a period, in an editor with a list of conditions. */
async function choosePeriod(user: User, editor: HTMLElement) {
  await user.click(within(editor).getByRole("combobox", { name: "Condition" }));
  await user.click(await screen.findByRole("option", { name: "is in" }));
}

const howMany = (editor: HTMLElement) =>
  within(editor).getByRole<HTMLInputElement>("spinbutton", { name: "How many" });

describe.each([
  { where: "a filter's own period", more: false, was: "3", applied: "the previous 3 months" },
  { where: "a filter's More conditions", more: true, was: "30", applied: "the previous 30 days" },
])("$where", ({ more, was, applied }) => {
  /** Opens the filter on a date, and empties its period's number. */
  async function emptied() {
    const user = userEvent.setup();
    const view = renderSentence();
    await user.click(screen.getByRole("button", { name: "Add a filter" }));
    const editor = await screen.findByRole("dialog", { name: "Filter" });
    await user.click(within(editor).getByRole("option", { name: "Created at" }));
    if (more) {
      await user.click(within(editor).getByRole("button", { name: "More conditions" }));
      await choosePeriod(user, editor);
    }
    const field = howMany(editor);
    expect(field.value).toBe(was);
    await user.clear(field);
    const words = () => sentenceText(sentence(view.query(), metadata.provider));
    return { user, editor, field, words };
  }

  it("is not applied by Enter while its number is missing", async () => {
    const { user, editor, field, words } = await emptied();
    await user.keyboard("{Enter}");
    expect(within(editor).getByRole("alert").textContent).toBe(NEEDED);
    expect(field.value).toBe("");
    expect(words()).toBe("Orders");
    await user.type(field, "6{Enter}");
    await waitFor(() => expect(words()).toMatch(/^Orders where Created at is in the previous 6 /));
  });

  it("is not applied by its button while its number is missing", async () => {
    const { user, editor, field, words } = await emptied();
    const button = within(editor).getAllByRole("button", { name: "Add filter" }).at(-1);
    if (button === undefined) throw new Error("No button");
    await user.click(button);
    expect(within(editor).getByRole("alert").textContent).toBe(NEEDED);
    expect(field.value).toBe("");
    expect(document.activeElement).toBe(field);
    expect(words()).toBe("Orders");
  });

  it("has its number back on Escape, and is applied with it", async () => {
    const { user, editor, field, words } = await emptied();
    await user.type(field, "4{Backspace}{Escape}");
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe(was);
    expect(within(editor).queryByRole("alert")).toBeNull();
    expect(words()).toBe("Orders");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(words()).toBe(`Orders where Created at is in ${applied}`));
  });
});

describe("a row policy on a period", () => {
  /** Opens a new policy on a date for one group, and empties its period's number. */
  async function emptied() {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    const source = api.addSource("Shop", [["orders", "id:integer", "created:datetime"]]);
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    held.grants = [
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "table", tableId: api.tableId(source.id, "orders") },
        level: "query",
      },
    ];
    openApp("/admin/permissions", api);
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Orders" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Created" }));
    await choosePeriod(user, editor);
    const field = howMany(editor);
    expect(field.value).toBe("30");
    await user.clear(field);
    return { user, api, editor, field };
  }

  /** Saves the page's changes; the policy sent, if any was. */
  async function saved(user: User, api: FakePeopleNovi) {
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(grantsSent(api)).toHaveLength(1));
    return grantsSent(api)[0]?.rowPolicy;
  }

  it.each([
    ["Enter", (user: User) => user.keyboard("{Enter}")],
    [
      "its button",
      (user: User, editor: HTMLElement) =>
        user.click(within(editor).getByRole("button", { name: "Limit rows" })),
    ],
  ])("is not made by %s while its number is missing", async (_, act) => {
    const { user, api, editor, field } = await emptied();
    await act(user, editor);
    expect(within(editor).getByRole("alert").textContent).toBe(NEEDED);
    expect(field.value).toBe("");
    // There is no policy, and nothing to save.
    expect(screen.queryByText("only rows where")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    await user.type(field, "7{Enter}");
    await screen.findByRole("button", {
      name: "Rows of Support on Orders: Created is in the previous 7 days",
    });
    expect(await saved(user, api)).toMatchObject({ fn: "time-relative", options: { amount: 7 } });
  });

  it("has its number back on Escape, and is made with it", async () => {
    const { user, api, editor, field } = await emptied();
    await user.type(field, "4{Backspace}{Escape}");
    expect(field.value).toBe("30");
    expect(within(editor).queryByRole("alert")).toBeNull();
    await user.keyboard("{Enter}");
    await screen.findByRole("button", {
      name: "Rows of Support on Orders: Created is in the previous 30 days",
    });
    expect(await saved(user, api)).toMatchObject({ fn: "time-relative", options: { amount: 30 } });
  });
});

/** A chart's settings with two numbers of one kind, the second changed from 20. */
const TWO_NUMBERS = [
  {
    what: "a dial's bands",
    type: "gauge",
    field: "Band 2 ends at",
    holding: (second: number): StoredSettings => ({ bands: [{ to: 10 }, { to: second }] }),
  },
  {
    what: "a column's color steps",
    type: "table",
    field: "Step 2 starts at",
    holding: (second: number): StoredSettings => {
      const steps = [10, second].map((value) => ({ value, color: "#109e7f" }));
      return { columns: { sum_total: { display: { thresholds: { steps } } } } };
    },
  },
];

describe("a chart's settings", () => {
  useBoxes();

  it.each(TWO_NUMBERS)(
    "keep $what while one's field is empty, and never make it 0",
    async ({ type, field, holding }) => {
      const user = userEvent.setup();
      function Panel() {
        const [settings, setSettings] = useState(holding(20));
        return (
          <>
            <VisualizationSettings
              result={fixtures.totalRevenue()}
              type={type}
              settings={settings}
              onChange={(next) => setSettings(next)}
            />
            <output data-testid="stored">{JSON.stringify(settings)}</output>
          </>
        );
      }
      renderWithRegistry(<Panel />);
      const stored = () => JSON.parse(screen.getByTestId("stored").textContent ?? "");
      if (type === "table") {
        await user.click(await screen.findByRole("button", { name: /^Sum of Total/ }));
      }
      const second = await screen.findByRole<HTMLInputElement>("spinbutton", { name: field });
      await user.clear(second);
      await user.tab();
      expect(second.value).toBe("");
      expect(screen.getByRole("alert").textContent).toBe(NEEDED);
      expect(stored()).toEqual(holding(20));
      await user.type(second, "30");
      expect(stored()).toEqual(holding(30));
    },
  );
});
