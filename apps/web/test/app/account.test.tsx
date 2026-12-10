import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeBrowserNovi, newId } from "./fake.ts";
import { openTab } from "./harness.tsx";

/** The account page says how the person signs in, and offers a password change only where the password is theirs. */

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe("how a person signs in", () => {
  it("names their providers, and offers no password change without a password of theirs", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const okta = { id: newId(), name: "Okta" };
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [okta],
      sessionProvider: okta,
    });
    api.signedIn = ana.id;
    openTab(api, "/account");
    expect(await screen.findByText("Okta")).toBeTruthy();
    expect(screen.getByText("Signs in with")).toBeTruthy();
    expect(screen.queryByLabelText("Current password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Change password" })).toBeNull();
  });

  it("names their password beside their providers, and lets them change it", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.signInWays.set(ana.id, {
      canChangePassword: true,
      password: true,
      providers: [{ id: newId(), name: "Okta" }],
      sessionProvider: null,
    });
    api.signedIn = ana.id;
    openTab(api, "/account");
    expect(await screen.findByText("Password and Okta")).toBeTruthy();
    expect(screen.getByLabelText("Current password")).toBeTruthy();
  });
});
