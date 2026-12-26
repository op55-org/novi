import { setLimit } from "@novi/query";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VisualizationSettings } from "../src/features/visualization/index.ts";
import { openApp } from "./admin/harness.tsx";
import { FakePeopleNovi } from "./admin/people/fake.ts";
import { openLimit, ordersQuery, renderSentence } from "./questions/fixtures.tsx";
import { renderWithRegistry, useBoxes } from "./visualization/harness.tsx";

/**
 * What stands after something is typed over a number, on three screens
 * whose fields are the one control (`ui/NumberField.tsx`): a goal in a
 * chart's settings, how long runs are kept in the site's settings, and a
 * question's row limit. An entry that is not a number as a whole changes
 * nothing, and stays in the field with what to type under it.
 */

/** What stands: a number, nothing, or what was there before. */
type Stands = number | null | "before";

interface Entry {
  typed: string;
  pasted?: boolean;
  stands: Stands;
  says?: string;
  /** Where a field takes whole numbers only, if that is otherwise. */
  whole?: { stands: Stands; says: string };
}

/** What a field says of an entry that is no plain number, and of one of a part. */
const ANY = "Type the number with digits only, like 1000 or 0.5.";
const WHOLE_ONLY = "Type the number with digits only, like 1000.";
const NO_PART = "Type a whole number, like 1000.";

const ENTRIES: Entry[] = [
  { typed: "600K", stands: "before", says: ANY },
  { typed: "$600,000", stands: "before", says: ANY },
  { typed: "1e3", stands: 1000, whole: { stands: "before", says: WHOLE_ONLY } },
  { typed: "-", stands: "before", says: ANY },
  { typed: "1.", stands: 1, whole: { stands: "before", says: NO_PART } },
  { typed: ".5", stands: 0.5, whole: { stands: "before", says: NO_PART } },
  { typed: "", stands: null },
  { typed: "1 000", pasted: true, stands: "before", says: ANY },
  { typed: "1,000", pasted: true, stands: "before", says: ANY },
  { typed: "$600", pasted: true, stands: "before", says: ANY },
];

const WHOLE = ENTRIES.map(
  ({ whole, ...entry }): Entry => ({
    ...entry,
    ...(entry.says === ANY ? { says: WHOLE_ONLY } : {}),
    ...whole,
  }),
);

/** Types over what a field holds, as a person does: emptied first, then a key at a time. */
async function enter(
  user: ReturnType<typeof userEvent.setup>,
  field: HTMLElement,
  { typed, pasted }: Entry,
) {
  await user.clear(field);
  if (pasted) await user.paste(typed);
  else if (typed !== "") await user.type(field, typed);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a chart's goal", () => {
  useBoxes();

  const RESULTS = {
    line: fixtures.revenueByMonth,
    pie: fixtures.revenueByCategory,
    gauge: fixtures.totalRevenue,
  };

  /** The settings of a chart, and what is stored of them; `change` sets some from elsewhere on the page. */
  function open(start: StoredSettings, type: keyof typeof RESULTS = "line") {
    const result = RESULTS[type]();
    let change = (_: StoredSettings) => {};
    function Panel() {
      const [settings, setSettings] = useState(start);
      change = (some) => setSettings((now) => ({ ...now, ...some }));
      return (
        <>
          <VisualizationSettings
            result={result}
            type={type}
            settings={settings}
            onChange={(next) => setSettings(next)}
          />
          <output data-testid="stored">{JSON.stringify(settings)}</output>
        </>
      );
    }
    renderWithRegistry(<Panel />);
    return {
      stored: () => JSON.parse(screen.getByTestId("stored").textContent ?? "") as StoredSettings,
      change: (some: StoredSettings) => act(() => change(some)),
    };
  }

  it.each(ENTRIES)("$typed", async (entry) => {
    const user = userEvent.setup();
    const { stored } = open({ goal: 30_000 });
    const field = await screen.findByRole<HTMLInputElement>("spinbutton", { name: /^Goal line/ });
    await enter(user, field, entry);
    await user.tab();
    const goal = entry.stands === "before" ? 30_000 : entry.stands;
    // Emptied, it is automatic again: nothing is stored.
    expect(stored()).toEqual(goal === null ? {} : { goal });
    // What was not taken is still there to mend, over a chart drawn as before.
    if (entry.stands === "before") expect(field.value).toBe(entry.typed);
    else expect(field.value).toBe(goal === null ? "" : String(goal));
    expect(screen.queryByRole("alert")?.textContent).toBe(entry.says);
  });

  it("is left automatic by an entry that is no number, as any setting that was", async () => {
    const user = userEvent.setup();
    const { stored } = open({}, "pie");
    await user.click(await screen.findByRole("button", { name: "More options" }));
    const slices = screen.getByRole<HTMLInputElement>("spinbutton", { name: /^Most slices/ });
    const before = slices.value;
    await user.clear(slices);
    await user.type(slices, "6");
    expect(stored()).toMatchObject({ maxSlices: 6 });
    await user.type(slices, "K");
    expect(stored()).toEqual({});
    await user.keyboard("{Escape}");
    expect(slices.value).toBe(before);
    expect(stored()).toEqual({});
  });

  it.each([
    ["dropped", "{Escape}"],
    ["no number again", "K"],
  ])(
    "gives back the goal alone where an entry mended after another setting changed is %s",
    async (_, key) => {
      const user = userEvent.setup();
      const { stored } = open({ goal: 30_000, goalLabel: "First" });
      const goal = await screen.findByRole("spinbutton", { name: /^Goal line/ });
      await enter(user, goal, { typed: "600K", stands: "before" });
      await user.tab();
      const label = screen.getByRole("textbox", { name: /^Goal label/ });
      await user.clear(label);
      await user.type(label, "New plan");
      await enter(user, goal, { typed: "121", stands: 121 });
      expect(stored()).toEqual({ goal: 121, goalLabel: "New plan" });
      await user.keyboard(key);
      expect(stored()).toEqual({ goal: 30_000, goalLabel: "New plan" });
    },
  );

  it("gives back the goal alone where another setting changed while it was typed", async () => {
    const user = userEvent.setup();
    const { stored, change } = open({ goal: 30_000 });
    const goal = await screen.findByRole("spinbutton", { name: /^Goal line/ });
    await enter(user, goal, { typed: "121", stands: 121 });
    change({ goalLabel: "New plan" });
    await user.keyboard("{Escape}");
    expect(stored()).toEqual({ goal: 30_000, goalLabel: "New plan" });
  });

  it("gives back one end of a dial's bands, and keeps another's", async () => {
    const user = userEvent.setup();
    const { stored } = open({ bands: [{ to: 10 }, { to: 20 }] }, "gauge");
    const first = await screen.findByRole("spinbutton", { name: "Band 1 ends at" });
    await enter(user, first, { typed: "1K", stands: "before" });
    await enter(user, screen.getByRole("spinbutton", { name: "Band 2 ends at" }), {
      typed: "30",
      stands: 30,
    });
    await enter(user, first, { typed: "5", stands: 5 });
    expect(stored()).toEqual({ bands: [{ to: 5 }, { to: 30 }] });
    await user.keyboard("{Escape}");
    expect(stored()).toEqual({ bands: [{ to: 10 }, { to: 30 }] });
  });
});

describe("how long runs are kept", () => {
  it.each(WHOLE)("$typed", async (entry) => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const runs = await screen.findByRole("group", { name: "Runs kept (days)" });
    const field = within(runs).getByRole<HTMLInputElement>("spinbutton", { name: "Days" });
    expect(field.value).toBe("90");
    await enter(user, field, entry);
    await user.tab();
    const days = entry.stands === "before" ? 90 : entry.stands;
    if (entry.stands === "before") expect(field.value).toBe(entry.typed);
    else expect(field.value).toBe(days === null ? "" : String(days));
    if (entry.says) expect(within(runs).getByRole("alert").textContent).toBe(entry.says);
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
    // What did not change is not there to save.
    expect(save.disabled).toBe(entry.stands === "before");
    if (entry.stands === "before") return;
    await user.click(save);
    if (days === null) {
      expect(within(runs).getByText("A number of days is needed.")).toBeTruthy();
      expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
      return;
    }
    await waitFor(() =>
      expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
        revision: 0,
        runsKeptDays: days,
      }),
    );
  });
});

describe("a form with an entry that is no number", () => {
  it("sends nothing until it is mended, then what the page says", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const runs = await screen.findByRole("group", { name: "Runs kept (days)" });
    const field = within(runs).getByRole<HTMLInputElement>("spinbutton", { name: "Days" });
    await user.clear(field);
    await user.paste("1 000");
    // Something else on the page changed, so there is something to save.
    const name = screen.getByRole("textbox", { name: "Site name" });
    await user.type(name, " East");
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
    expect(save.disabled).toBe(false);
    await user.click(save);
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("1 000");
    await user.clear(field);
    await user.type(field, "1000");
    await user.click(save);
    await waitFor(() =>
      expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toMatchObject({ runsKeptDays: 1000 }),
    );
  });
});

describe("a question's row limit", () => {
  const start = () => setLimit(ordersQuery(), 0, 25).query;
  // A limit has a number, or is taken out of the question.
  const needed = WHOLE.map(
    (entry): Entry =>
      entry.stands === null ? { ...entry, stands: "before", says: "A number is needed." } : entry,
  );

  it.each(needed)("$typed", async (entry) => {
    const user = userEvent.setup();
    const view = renderSentence(start());
    const popover = await openLimit(user);
    const field = within(popover).getByRole<HTMLInputElement>("spinbutton", {
      name: "Number of rows",
    });
    expect(field.value).toBe("25");
    await enter(user, field, entry);
    await user.keyboard("{Enter}");
    if (typeof entry.stands === "number") {
      await waitFor(() => expect(view.query().stages[0]?.limit).toBe(entry.stands));
      return;
    }
    // Nothing was sent, and what was typed is still there to mend.
    expect(view.query().stages[0]?.limit).toBe(25);
    expect(field.isConnected).toBe(true);
    expect(within(popover).queryByRole("alert")?.textContent).toBe(entry.says);
    expect(field.value).toBe(entry.typed);
  });

  it("drops what was typed on the first Escape, and closes on the next", async () => {
    const user = userEvent.setup();
    const view = renderSentence(start());
    const popover = await openLimit(user);
    const field = within(popover).getByRole<HTMLInputElement>("spinbutton", {
      name: "Number of rows",
    });
    await user.clear(field);
    await user.type(field, "600K{Escape}");
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("25");
    expect(within(popover).queryByRole("alert")).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(field.isConnected).toBe(false));
    expect(view.query().stages[0]?.limit).toBe(25);
  });
});
