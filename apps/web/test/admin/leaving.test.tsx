import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engine } from "./engines.ts";
import { FakeNovi, openApp, savedSource } from "./harness.tsx";
import { FakePeopleNovi } from "./people/fake.ts";
import { FakeSignInNovi } from "./sign-in/fake.ts";

/** An administrator's form asks before it is left with something typed and not saved. */

afterEach(() => {
  vi.unstubAllGlobals();
});

function sourceBeingChanged() {
  const api = new FakeNovi();
  const source = savedSource(engine("postgres"), {
    settings: { host: "db.internal", port: 5432, database: "shop", user: "reader", tls: "require" },
    secrets: { password: { set: true }, caCertificate: { set: false } },
  });
  api.seed(source);
  return { api, path: `/admin/datasources/${source.id}` };
}

const FORMS = [
  {
    form: "the settings",
    start: () => ({ api: new FakePeopleNovi(), path: "/admin/settings" }),
    field: "Site name",
    lost: "Your changes to the settings will be lost.",
  },
  {
    form: "a data source",
    start: sourceBeingChanged,
    field: "Name",
    lost: "What you typed in this form will be lost.",
  },
  {
    form: "a new sign-in provider",
    start: () => ({ api: new FakeSignInNovi(), path: "/admin/sign-in/new?type=oidc" }),
    field: /^Name/,
    lost: "What you typed in this form will be lost.",
  },
];

describe("leaving a form with something not saved", () => {
  it.each(FORMS)("asks first for $form, and stays when asked to", async (each) => {
    const user = userEvent.setup();
    const { api, path } = each.start();
    const { router } = openApp(path, api);
    const field = (await screen.findByRole("textbox", { name: each.field })) as HTMLInputElement;
    const people = () => {
      const [link] = screen.getAllByRole("link", { name: "People" });
      if (!link) throw new Error("No link to People");
      return link;
    };
    await user.type(field, " typed");
    await user.click(people());
    const asked = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(within(asked).getByText(each.lost)).toBeTruthy();
    await user.click(within(asked).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(router.state.location.pathname).toBe(path);
    expect(field.value).toMatch(/ typed$/);

    await user.click(people());
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave" }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/admin/people"));
  });

  it.each(FORMS)("asks nothing for $form when nothing was typed", async (each) => {
    const user = userEvent.setup();
    const { api, path } = each.start();
    const { router } = openApp(path, api);
    await screen.findByRole("textbox", { name: each.field });
    const [people] = screen.getAllByRole("link", { name: "People" });
    if (!people) throw new Error("No link to People");
    await user.click(people);
    await waitFor(() => expect(router.state.location.pathname).toBe("/admin/people"));
  });
});
