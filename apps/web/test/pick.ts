import { screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";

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
