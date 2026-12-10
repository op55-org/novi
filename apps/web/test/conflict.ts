import { within } from "@testing-library/react";

/** One thing a conflict says someone else changed: its label, and both values where it shows them. */
export interface ChangedRow {
  label: string;
  yours?: string;
  theirs?: string;
}

/**
 * The rows of a conflict's "What they changed" as a person reads them:
 * each label, with the value under "Yours" and under "Theirs" where the
 * row shows them.
 */
export function changedRows(dialog: HTMLElement): ChangedRow[] {
  const list = within(dialog).getByRole("list", { name: "What they changed" });
  return within(list)
    .getAllByRole("listitem")
    .map((item) => {
      const row: ChangedRow = { label: item.firstChild?.textContent ?? "" };
      for (const term of item.querySelectorAll("dt")) {
        const value = term.nextElementSibling?.textContent ?? "";
        if (term.textContent === "Yours") row.yours = value;
        if (term.textContent === "Theirs") row.theirs = value;
      }
      return row;
    });
}
