import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engine } from "./engines.ts";
import { FakeNovi, field, openApp, savedSource, table } from "./harness.tsx";

/**
 * How much a change to one field of a wide table draws again: that field,
 * however many others the table has. A field's choices of meaning are
 * worked out each time its row is drawn, which is what is counted.
 */

const drawn = vi.hoisted(() => ({ rows: 0 }));

vi.mock("../../src/features/admin/data-model/words.ts", async (importOriginal) => {
  const words =
    await importOriginal<typeof import("../../src/features/admin/data-model/words.ts")>();
  return {
    ...words,
    meaningChoices: (...args: Parameters<typeof words.meaningChoices>) => {
      drawn.rows += 1;
      return words.meaningChoices(...args);
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const FIELDS = 40;

describe("a wide table's fields", () => {
  it("are not drawn again when another one is changed and saved", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), { name: "Shop" });
    const orders = table(
      source.id,
      "orders",
      Array.from({ length: FIELDS }, (_, n) => field(`f_${n}`, { displayName: `Field ${n}` })),
      { schema: "public", displayName: "Orders" },
    );
    api.seed(source, [orders]);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    const meaning = await screen.findByRole("combobox", { name: "Meaning of Field 7" });
    expect(drawn.rows).toBeGreaterThanOrEqual(FIELDS);

    drawn.rows = 0;
    await user.click(meaning);
    await user.click(await screen.findByRole("option", { name: "Email address" }));
    await waitFor(() => expect(api.callsTo("PATCH", /^\/api\/v1\/fields\//)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText("Saving")).toBeNull());
    await screen.findByText("Saved");

    expect(meaning.textContent).toContain("Email address");
    // The field itself, for each step of its save; not one drawing for each field.
    expect(drawn.rows).toBeGreaterThan(0);
    expect(drawn.rows).toBeLessThan(FIELDS / 2);
  });
});
