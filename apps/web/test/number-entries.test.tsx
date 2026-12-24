import { setLimit } from "@novi/query";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor, within } from "@testing-library/react";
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
 * question's row limit. An entry that is not a number as a whole leaves
 * what was there, and the field says so.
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

const ENTRIES: Entry[] = [
  { typed: "600K", stands: "before", says: "“600K” is not a plain number." },
  { typed: "$600,000", stands: "before", says: "“$600,000” is not a plain number." },
  { typed: "1e3", stands: 1000 },
  { typed: "-", stands: "before", says: "“-” is not a plain number." },
  { typed: "1.", stands: 1 },
  {
    typed: ".5",
    stands: 0.5,
    whole: { stands: "before", says: "“.5” is not a whole number." },
  },
  { typed: "", stands: null },
  { typed: "1 000", pasted: true, stands: "before", says: "“1 000” is not a plain number." },
];

const WHOLE = ENTRIES.map(({ whole, ...entry }) => ({ ...entry, ...whole }));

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

  function open(start: StoredSettings, type = "line") {
    const result = type === "line" ? fixtures.revenueByMonth() : fixtures.revenueByCategory();
    function Panel() {
      const [settings, setSettings] = useState(start);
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
    return () => JSON.parse(screen.getByTestId("stored").textContent ?? "") as StoredSettings;
  }

  it.each(ENTRIES)("$typed", async (entry) => {
    const user = userEvent.setup();
    const stored = open({ goal: 30_000 });
    const field = await screen.findByRole<HTMLInputElement>("spinbutton", { name: /^Goal line/ });
    await enter(user, field, entry);
    await user.tab();
    const goal = entry.stands === "before" ? 30_000 : entry.stands;
    // Emptied, it is automatic again: nothing is stored.
    expect(stored()).toEqual(goal === null ? {} : { goal });
    expect(field.value).toBe(goal === null ? "" : String(goal));
    expect(screen.queryByRole("alert")?.textContent).toBe(entry.says);
  });

  it("is left automatic by an entry that is no number, as any setting that was", async () => {
    const user = userEvent.setup();
    const stored = open({}, "pie");
    await user.click(await screen.findByRole("button", { name: "More options" }));
    const slices = screen.getByRole<HTMLInputElement>("spinbutton", { name: /^Most slices/ });
    const before = slices.value;
    await user.clear(slices);
    await user.type(slices, "6");
    expect(stored()).toMatchObject({ maxSlices: 6 });
    await user.type(slices, "K");
    expect(stored()).toEqual({});
    await user.tab();
    expect(slices.value).toBe(before);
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
    expect(field.value).toBe(days === null ? "" : String(days));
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

describe("a question's row limit", () => {
  const start = () => setLimit(ordersQuery(), 0, 25).query;

  it.each(WHOLE)("$typed", async (entry) => {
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
