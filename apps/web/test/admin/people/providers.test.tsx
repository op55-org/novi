import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";

/**
 * What a sign-in provider gives a person, on their page: how they sign in,
 * and the attributes it gives, shown as they are and never changed here;
 * and adding someone while single sign-on is required, which makes no link.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a person who signs in through a provider", () => {
  it("says how they sign in, and shows what it gives apart from what can be changed", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const lena = api.addPerson({
      name: "Lena Kovač",
      email: "lena@example.com",
      throughOkta: true,
      attributes: { department: [" Sales ", "Field"], level: 3 },
      given: ["department"],
    });
    openApp(`/admin/people/${lena.id}`, api);

    expect(await screen.findByText("Signs in with Okta")).toBeTruthy();
    const given = screen.getByText("Attributes from Okta").closest(".ui-field") as HTMLElement;
    expect(
      Array.from(given.querySelectorAll(".people-given__value"), (value) => value.textContent),
    ).toEqual([" Sales ", "Field"]);
    // Only what an administrator sets is a field to change.
    expect(screen.queryByRole("textbox", { name: "Name of department" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Name of level" })).toBeTruthy();

    await user.type(screen.getByRole("textbox", { name: "Value of level" }), "4");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PATCH", /^\/api\/v1\/users\//)).toHaveLength(1));
    // What the provider gives is sent back as it was read, which the server requires.
    expect(api.callsTo("PATCH", /^\/api\/v1\/users\//)[0]?.body).toEqual({
      revision: 1,
      attributes: { level: [3, 4], department: [" Sales ", "Field"] },
    });
    expect(lena.attributes.department).toEqual([" Sales ", "Field"]);
  });

  it("refuses, before sending, an attribute of the name a provider gives", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const lena = api.addPerson({
      name: "Lena Kovač",
      email: "lena@example.com",
      throughOkta: true,
      attributes: { department: "Sales" },
      given: ["department"],
    });
    openApp(`/admin/people/${lena.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Add an attribute" }));
    await user.type(screen.getByRole("textbox", { name: "Name of attribute 1" }), "department");
    await user.type(screen.getByRole("textbox", { name: "Value of department" }), "Finance");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Okta gives department.")).toBeTruthy();
    expect(api.callsTo("PATCH", /^\/api\/v1\/users\//)).toHaveLength(0);
  });
});

describe("adding someone while single sign-on is required", () => {
  it("makes no link, and says how they sign in", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.ssoRequired = true;
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite someone" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Bo Ode");
    await user.type(within(dialog).getByRole("textbox", { name: "Email" }), "bo@example.com");
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));
    const added = await screen.findByRole("dialog", { name: "Bo Ode is added" });
    expect(
      within(added).getByText(
        "Single sign-on is required here, so there is no invitation link. They sign in through your organization's provider.",
      ),
    ).toBeTruthy();
    expect(within(added).queryByRole("textbox")).toBeNull();
  });
});
