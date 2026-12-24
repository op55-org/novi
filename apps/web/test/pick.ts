import { screen, waitFor, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { expect } from "vitest";

/**
 * Chooses a collection in an open collection picker as a person does:
 * opens each collection on the way (`path`, from the top), then chooses
 * the last.
 */
export async function pickCollection(user: UserEvent, path: readonly string[]): Promise<void> {
  const tree = (await screen.findAllByRole("dialog", { name: "Collections" })).at(-1);
  if (!tree) throw new Error("No collection picker is open.");
  for (const name of path.slice(0, -1)) {
    await user.click(await within(tree).findByRole("button", { name: `Show what is in ${name}` }));
  }
  const last = path.at(-1) ?? "";
  await user.click(await within(tree).findByRole("button", { name: last }));
}

/**
 * Presses Move in the dialog a collection was just chosen in, once it takes
 * a press. Share keeps it disabled until the server has said whether the
 * move may be made, and a dialog that is still working ignores it: a press
 * before then is lost, and nothing follows it.
 */
export async function pressMove(user: UserEvent, dialog: HTMLElement): Promise<void> {
  const move = () => within(dialog).getByRole("button", { name: "Move" });
  await waitFor(() => {
    expect(move()).toHaveProperty("disabled", false);
    expect(move().getAttribute("aria-busy")).toBeNull();
  });
  await user.click(move());
}
