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

describe("disconnecting someone from a provider", () => {
  it("asks, saying what goes, and shows them as they are after", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const lena = api.addPerson({
      name: "Lena Kovač",
      email: "lena@example.com",
      throughOkta: true,
      attributes: { department: "Sales", level: 3 },
      given: ["department"],
    });
    openApp(`/admin/people/${lena.id}`, api);
    expect(await screen.findByText("Signs in with Okta")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disconnect from Okta" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Disconnect Lena Kovač from Okta?",
    });
    expect(
      within(dialog).getByText(
        "They are signed out of sessions begun through Okta, lose the groups and attributes it gave them, and their tokens are revoked. Their next sign-in through it is treated as their first.",
      ),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(api.callsTo("DELETE", /^\/api\/v1\/users\/[^/]+\/identities\//)).toHaveLength(1),
    );
    await waitFor(() => expect(screen.queryByText("Signs in with Okta")).toBeNull());
    expect(lena.attributes).toEqual({ level: 3 });
  });

  it("shows the server's refusal when it would leave no administrator who can sign in", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const lena = api.addPerson({
      name: "Lena Kovač",
      email: "lena@example.com",
      throughOkta: true,
      lastWayIn: true,
    });
    openApp(`/admin/people/${lena.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disconnect from Okta" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Disconnect Lena Kovač from Okta?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(
      await within(dialog).findByText(
        "Disconnecting Lena Kovač from Okta would leave Novi with no administrator who can sign in. First make someone who signs in another way (with a password, or through another provider) an administrator.",
      ),
    ).toBeTruthy();
    expect(lena.throughOkta).toBe(true);
  });
});

describe("an address no one verified", () => {
  it("is shown so wherever the person is listed, and gets no link", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const squatter = api.addPerson({
      name: "The CEO",
      email: "ceo@example.com",
      hasPassword: false,
      throughOkta: true,
      emailVerified: false,
    });
    const app = openApp("/admin/people", api);
    expect(await screen.findByText("ceo@example.com, not verified")).toBeTruthy();
    await app.router.navigate({ to: "/admin/people/$id", params: { id: squatter.id } });
    expect(await screen.findByText("Address not verified")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New invitation link" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Disconnect from Okta" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "New invitation link" })).toBeNull();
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
