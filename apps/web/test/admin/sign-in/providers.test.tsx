import { createMemoryHistory } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createNoviApp, NoviApp } from "../../../src/app/create.tsx";
import { goAway } from "../../../src/features/auth/away.ts";
import { changedRows } from "../../conflict.ts";
import { toastSaying } from "../../toast.ts";
import { openApp, refuse } from "../harness.tsx";
import { ADMIN_ID, FakeSignInNovi, SALES_ID } from "./fake.ts";

/**
 * The sign-in screens hold to what the server holds: a provider's draft
 * keeps the revision it was started from; a secret is never shown and is
 * kept unless replaced; the callback address comes first; a trial's answer
 * is taken out of the address and shown once; requiring single sign-on
 * says who could not sign in, and is offered only to someone signed in
 * through a provider.
 */

vi.mock("../../../src/features/auth/away.ts", () => ({ goAway: vi.fn(() => true) }));

beforeEach(() => vi.mocked(goAway).mockClear());
afterEach(() => vi.unstubAllGlobals());

const patches = (api: FakeSignInNovi) => api.callsTo("PATCH", /^\/api\/v1\/sign-in-providers\//);

describe("adding a provider", () => {
  it("shows the callback address first, checks the settings, and adds it turned off", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    api.check = (settings) =>
      settings.issuer === "https://login.example.com"
        ? { ok: true }
        : { ok: false, problem: "Novi could not reach id.example.com." };
    const app = openApp("/admin/sign-in/new", api);

    const callback = await screen.findByRole("textbox", { name: "Callback address" });
    expect((callback as HTMLInputElement).value).toBe(
      "https://novi.example.com/auth/oidc/callback",
    );
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();

    await user.type(screen.getByRole("textbox", { name: /^Name/ }), "Okta");
    await user.type(screen.getByRole("textbox", { name: /^Issuer/ }), "https://id.example.com");
    await user.type(screen.getByRole("textbox", { name: /^Client ID/ }), "novi");
    await user.type(screen.getByLabelText(/^Client secret/), "s3cret");

    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("Novi could not reach id.example.com.")).toBeTruthy();
    // A change to the settings drops what the check found.
    await user.type(screen.getByRole("textbox", { name: /^Issuer/ }), "/x");
    await waitFor(() =>
      expect(screen.queryByText("Novi could not reach id.example.com.")).toBeNull(),
    );

    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(app.router.state.location.pathname).toMatch(/^\/admin\/sign-in\/0/));
    const [created] = api.callsTo("POST", /^\/api\/v1\/sign-in-providers$/);
    expect(created?.body).toEqual({
      type: "oidc",
      slug: "oidc",
      name: "Okta",
      settings: {
        issuer: "https://id.example.com/x",
        clientId: "novi",
        clientSecret: "s3cret",
        scopes: "openid email profile",
      },
    });
    // Its page: the secret is said to be saved, never shown; it is off.
    expect(await screen.findByText("Saved. It is not shown.")).toBeTruthy();
    expect(screen.queryByDisplayValue("s3cret")).toBeNull();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
  });

  it("says what the server found wrong with a setting, beside it", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    openApp("/admin/sign-in/new", api);
    await user.type(await screen.findByRole("textbox", { name: /^Name/ }), "Okta");
    await user.type(screen.getByRole("textbox", { name: /^Issuer/ }), "http://id.example.com");
    await user.type(screen.getByRole("textbox", { name: /^Client ID/ }), "novi");
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    expect(
      (await screen.findAllByText("The issuer must be an https address.")).length,
    ).toBeGreaterThan(0);
    expect(api.providers.size).toBe(0);
  });
});

describe("a provider's page", () => {
  it("keeps the stored secret unless it is replaced, and sends only what changed", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    openApp(`/admin/sign-in/${okta.id}`, api);

    const name = await screen.findByRole("textbox", { name: /^Name/ });
    await user.clear(name);
    await user.type(name, "Okta SSO");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body).toEqual({ revision: 1, name: "Okta SSO" });
    expect(api.providers.get(okta.id)?.secrets.clientSecret).toBe(true);

    await user.click(await screen.findByRole("button", { name: "Replace Client secret" }));
    await user.type(screen.getByLabelText(/^Client secret/), "new-secret");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    expect(patches(api)[1]?.body).toMatchObject({
      revision: 2,
      settings: { clientSecret: "new-secret" },
    });
  });

  it("meets someone else's save with the revision it started from, and keeps mine on top", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    const app = openApp(`/admin/sign-in/${okta.id}`, api);

    const clientId = await screen.findByRole("textbox", { name: /^Client ID/ });
    await user.clear(clientId);
    await user.type(clientId, "novi-prod");

    // Another administrator renames it; the page reads it again.
    api.changeElsewhere(okta.id, { name: "Okta (main)" });
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() =>
      expect(
        api.callsTo("GET", new RegExp(`sign-in-providers/${okta.id}$`)).length,
      ).toBeGreaterThan(1),
    );
    expect((screen.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement).value).toBe("Okta");

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Someone else changed this provider",
    });
    // Their name beside the person's, which the person did not change.
    expect(changedRows(dialog)).toEqual([{ label: "Name", yours: "Okta", theirs: "Okta (main)" }]);
    expect(patches(api).at(-1)?.body).toMatchObject({ revision: 1 });

    await user.click(
      within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement).value).toBe(
      "Okta (main)",
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.providers.get(okta.id)?.settings.clientId).toBe("novi-prod"));
    expect(patches(api).at(-1)?.body).toMatchObject({ revision: 2 });
    expect(api.providers.get(okta.id)?.name).toBe("Okta (main)");
  });

  it("keeps what is typed while a save is on its way as a change on top of it", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    openApp(`/admin/sign-in/${okta.id}`, api);
    const name = await screen.findByRole("textbox", { name: /^Name/ });
    await user.type(name, " A");
    const held = api.wire.hold("PATCH", /sign-in-providers\//);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    // Pressing again while it is on its way sends nothing more.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await user.type(name, "B");
    held.end();
    await waitFor(() => expect(api.providers.get(okta.id)?.name).toBe("Okta A"));
    expect(patches(api)).toHaveLength(1);
    expect((name as HTMLInputElement).value).toBe("Okta AB");
    expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", false);
  });

  it("keeps a name put back while its save is on its way as a change", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    openApp(`/admin/sign-in/${okta.id}`, api);
    const name = (await screen.findByRole("textbox", { name: /^Name/ })) as HTMLInputElement;
    await user.type(name, " A");
    const held = api.wire.hold("PATCH", /sign-in-providers\//);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    await user.clear(name);
    await user.type(name, "Okta");
    held.end();
    expect(await screen.findByText(toastSaying("Saved"))).toBeTruthy();
    expect(name.value).toBe("Okta");
    expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", false);
  });

  it.each([
    ["made", "Saved Okta A"],
    ["refused", "Novi could not save Okta"],
  ])(
    "asks before the page is left during a save, and says there that it was %s",
    async (end, says) => {
      const user = userEvent.setup();
      const api = new FakeSignInNovi();
      const okta = api.addProvider({ name: "Okta" });
      const app = openApp(`/admin/sign-in/${okta.id}`, api);
      await user.type(await screen.findByRole("textbox", { name: /^Name/ }), " A");
      if (end === "refused") {
        api.wire.interrupt("PATCH", /sign-in-providers\//, () =>
          refuse(403, "forbidden", "Only administrators can do this."),
        );
      }
      const held = api.wire.hold("PATCH", /sign-in-providers\//);
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(held.count()).toBe(1));
      act(() => void app.router.navigate({ to: "/admin/sign-in" }));
      const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
      await user.click(within(leave).getByRole("button", { name: "Leave" }));
      await waitFor(() => expect(app.router.state.location.pathname).toBe("/admin/sign-in"));
      held.end();
      expect(await screen.findByText(toastSaying(says))).toBeTruthy();
      // The list they went to has it, though it was read before the answer.
      if (end === "made") expect(await screen.findByRole("link", { name: /Okta A/ })).toBeTruthy();
      else expect(screen.getByText("Only administrators can do this.")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Open" }));
      await waitFor(() =>
        expect(app.router.state.location.pathname).toBe(`/admin/sign-in/${okta.id}`),
      );
    },
  );

  /** The form of a new provider named Okta, whose adding waits for its answer. */
  async function adding() {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const held = api.wire.hold("POST", /^\/api\/v1\/sign-in-providers$/);
    const app = openApp("/admin/sign-in/new", api);
    const name = (await screen.findByRole("textbox", { name: /^Name/ })) as HTMLInputElement;
    await user.type(name, "Okta");
    await user.type(screen.getByRole("textbox", { name: /^Issuer/ }), "https://id.example.com");
    await user.type(screen.getByRole("textbox", { name: /^Client ID/ }), "novi");
    await user.type(screen.getByLabelText(/^Client secret/), "s3cret");
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(held.count()).toBe(1));
    return { user, api, app, held, name };
  }

  it("does not bring back a person who chose to leave while a provider was being added", async () => {
    const { user, api, app, held } = await adding();
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    // The answer comes once they said so, before the page they chose is shown.
    const stop = app.router.history.subscribe(() => {
      stop();
      held.end();
    });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await screen.findByRole("heading", { name: "Groups", level: 1 });
    expect(await screen.findByText(toastSaying("Added Okta"))).toBeTruthy();
    expect(app.router.state.location.pathname).toBe("/admin/groups");
    const [made] = [...api.providers.keys()];
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe(`/admin/sign-in/${made}`));
  });

  it("keeps what was changed while a provider was being added, to be saved to it", async () => {
    const { user, api, app, held, name } = await adding();
    await user.type(name, " main");
    held.end();
    expect(await screen.findByText(toastSaying("Added Okta"))).toBeTruthy();
    expect(app.router.state.location.pathname).toBe("/admin/sign-in/new");
    expect(name.value).toBe("Okta main");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(app.router.state.location.pathname).toMatch(/^\/admin\/sign-in\/0/));
    // The name alone: the secret was kept with what was added.
    expect(patches(api).map((call) => call.body)).toEqual([{ revision: 1, name: "Okta main" }]);
    expect(api.callsTo("POST", /^\/api\/v1\/sign-in-providers$/)).toHaveLength(1);
  });

  it("leaves someone typing where they type as a provider is added, and as it gets its page", async () => {
    const { user, api, app, held, name } = await adding();
    const field = () => screen.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    await user.click(name);
    await user.keyboard(" ma");
    held.end();
    expect(await screen.findByText(toastSaying("Added Okta"))).toBeTruthy();
    await user.keyboard("in");
    expect(document.activeElement).toBe(name);
    expect(name.value).toBe("Okta main");
    // Saved by Enter: nothing is changed since, so the provider's own page takes over.
    name.setSelectionRange(4, 4);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(name.isConnected).toBe(false));
    expect(app.router.state.location.pathname).toMatch(/^\/admin\/sign-in\/0/);
    // Its own address took the form's place: Back does not lead to one that adds it again.
    expect(app.router.history.length).toBe(1);
    expect(document.activeElement).toBe(field());
    expect(field().selectionStart).toBe(4);
    await user.keyboard(" EU");
    expect(field().value).toBe("Okta EU main");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(patches(api).map((call) => call.body)).toEqual([
        { revision: 1, name: "Okta main" },
        { revision: 2, name: "Okta EU main" },
      ]),
    );
    expect(api.callsTo("POST", /^\/api\/v1\/sign-in-providers$/)).toHaveLength(1);
  });

  it("keeps a key pressed as its page takes over from the form that added it", async () => {
    const { user, app, held, name } = await adding();
    await user.click(name);
    const stop = app.router.history.subscribe(() => {
      stop();
      fireEvent.change(name, { target: { value: "Okta m" } });
    });
    held.end();
    await waitFor(() => expect(name.isConnected).toBe(false));
    const field = screen.getByRole("textbox", { name: /^Name/ }) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    await user.keyboard("ain");
    expect(field.value).toBe("Okta main");
    expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", false);
  });

  it("sets who gets an account, and refuses rules the server would refuse before sending", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    openApp(`/admin/sign-in/${okta.id}`, api);

    await user.click(
      await screen.findByRole("radio", { name: "People with a verified address at these domains" }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByText(
        "Name at least one domain, or let anyone the provider signs in get an account.",
      ),
    ).toBeTruthy();
    expect(patches(api)).toHaveLength(0);

    await user.type(screen.getByRole("textbox", { name: "Domains" }), "Example.com{Enter}");
    await user.click(
      screen.getByRole("switch", { name: /People who have an account here sign in to it/ }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body).toEqual({
      revision: 1,
      admission: {
        newPeople: "domains",
        domains: ["example.com"],
        requiredClaim: null,
        existingAccounts: true,
        vouches: false,
      },
    });
  });

  it("vouches for addresses at the domains, and sets how long a sign-in lasts", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const entra = api.addProvider({ name: "Entra" });
    openApp(`/admin/sign-in/${entra.id}`, api);
    await user.click(
      await screen.findByRole("switch", { name: /Addresses at these domains are Entra's own/ }),
    );
    // The domains appear for it, and a look-alike letter is not folded into another domain.
    await user.type(screen.getByRole("textbox", { name: "Domains" }), "\u212Aorp.example{Enter}");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Enter a domain such as example.com.")).toBeTruthy();
    expect(patches(api)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: /^Remove .orp\.example/ }));
    await user.type(screen.getByRole("textbox", { name: "Domains" }), "Corp.example{Enter}");
    await user.click(screen.getByRole("combobox", { name: "Sign in again after" }));
    await user.click(await screen.findByRole("option", { name: "8 hours" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body).toEqual({
      revision: 1,
      admission: {
        newPeople: "none",
        domains: ["corp.example"],
        requiredClaim: null,
        existingAccounts: false,
        vouches: true,
      },
      sessionHours: 8,
    });
    expect(api.providers.get(entra.id)?.sessionHours).toBe(8);
  });

  it("turns it on, and asks before turning it off, saying who that signs out", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({
      name: "Okta",
      impact: {
        signedOut: 3,
        endsYourSession: false,
        loseWayIn: 2,
        memberships: 0,
        groups: [],
        attributes: 0,
      },
    });
    openApp(`/admin/sign-in/${okta.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(api.providers.get(okta.id)?.enabled).toBe(true));

    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off Okta?" });
    expect(
      await within(dialog).findByText(
        "3 people signed in through it are signed out. 2 people have no other way to sign in.",
      ),
    ).toBeTruthy();
    expect(api.providers.get(okta.id)?.enabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(api.providers.get(okta.id)?.enabled).toBe(false));
    expect(await screen.findByRole("button", { name: "Turn on" })).toBeTruthy();
  });

  it("says why turning it off is refused, and offers nothing to confirm", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta", enabled: true });
    api.required = true;
    openApp(`/admin/sign-in/${okta.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off Okta?" });
    expect(
      await within(dialog).findByText(
        "Single sign-on is required and this is the only provider on. Stop requiring single sign-on first.",
      ),
    ).toBeTruthy();
    const confirm = within(dialog).getByRole("button", { name: "Turn off" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    await user.click(confirm);
    expect(api.callsTo("PUT", /\/enabled$/)).toHaveLength(0);
  });

  it("asks before deleting, saying what goes with it, the administrator's own session included", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({
      name: "Okta",
      people: 3,
      impact: {
        signedOut: 1,
        endsYourSession: true,
        loseWayIn: 3,
        memberships: 4,
        groups: [
          { id: SALES_ID, name: "Sales" },
          { id: "01a24000-0000-7000-8000-000000000b02", name: "Support" },
        ],
        attributes: 2,
      },
    });
    const app = openApp(`/admin/sign-in/${okta.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete provider" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete Okta?" });
    expect(
      await within(dialog).findByText(
        "You are signed in through it, so you are signed out. 3 people have no other way to sign in. 4 memberships it gave end, in Sales, Support. 2 attributes it gave are removed. This cannot be undone.",
      ),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Delete provider" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/admin/sign-in"));
    expect(api.providers.size).toBe(0);
  });

  it("says when deleting would leave no administrator who can sign in, and the server's words if it comes to that", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({
      name: "Okta",
      strandsAdministrators: { turnOff: true, delete: true },
    });
    openApp(`/admin/sign-in/${okta.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete provider" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete Okta?" });
    expect(
      await within(dialog).findByText(
        "No administrator who can sign in would be left. First make someone who signs in another way an administrator.",
      ),
    ).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Delete provider" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(api.callsTo("DELETE", /sign-in-providers/)).toHaveLength(0);
    expect(api.providers.has(okta.id)).toBe(true);
  });
});

describe("trying a provider", () => {
  it("goes to the provider only once the form is saved", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    openApp(`/admin/sign-in/${okta.id}`, api);
    const name = await screen.findByRole("textbox", { name: /^Name/ });
    await user.type(name, "!");
    expect(screen.getByRole("button", { name: "Try it" })).toHaveProperty("disabled", true);
    await user.clear(name);
    await user.type(name, "Okta");

    await user.click(screen.getByRole("button", { name: "Try it" }));
    await waitFor(() =>
      expect(goAway).toHaveBeenCalledWith("https://login.example.com/authorize?state=t1"),
    );
    await user.click(screen.getByRole("button", { name: "Try it" }));
    expect(api.callsTo("POST", /\/trial$/)).toHaveLength(1);
  });

  it("takes the answer out of the address, shows it once, and maps a claim from it", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    api.trials.set("t1", {
      providerId: okta.id,
      by: "01a24000-0000-7000-8000-000000000a01",
      done: false,
    });
    api.trialAnswer = () => ({
      status: "signed-in",
      identity: { subject: "00u1", email: "bo@example.com", emailVerified: true, name: "Bo" },
      claims: [
        { name: "sub", value: "00u1" },
        { name: "groups", value: ["sales", " field "] },
        { name: "address", value: { country: "HR" } },
      ],
      decision: {
        admitted: false,
        failure: "not-admitted",
        user: null,
      },
    });
    const app = openApp(
      `/admin/sign-in/${okta.id}#trial=${encodeURIComponent("state=t1&code=c0de")}`,
      api,
    );

    expect(await screen.findByText("bo@example.com, verified")).toBeTruthy();
    expect(app.router.state.location.hash).toBe("");
    const [completed] = api.callsTo("POST", /\/trial\/complete$/);
    expect(completed?.body).toEqual({ response: "state=t1&code=c0de" });
    // Values as written, blanks kept; what Novi would do, in its own words.
    expect(screen.getByText(" field ", { normalizer: (text) => text })).toBeTruthy();
    expect(screen.getByText('{"country":"HR"}')).toBeTruthy();
    expect(
      screen.getByText(
        "Okta signed you in, but that does not give you an account here. Ask an administrator to add you, or to connect your account to Okta.",
      ),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Actions for groups" }));
    await user.click(await screen.findByRole("menuitem", { name: "Put people in a group by it" }));
    const dialog = await screen.findByRole("dialog", { name: "Put people in a group by groups" });
    await user.click(within(dialog).getByRole("combobox", { name: "When it holds" }));
    await user.click(await screen.findByRole("option", { name: "sales" }));
    await user.click(within(dialog).getByRole("combobox", { name: "Group" }));
    await user.click(await screen.findByRole("option", { name: "Sales" }));
    await user.click(within(dialog).getByRole("button", { name: "Add" }));

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body).toEqual({
      revision: 1,
      groupMappings: [{ claim: "groups", value: "sales", groupId: SALES_ID }],
    });
  });

  it("completes a trial on a page React draws twice, as it does in development", async () => {
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    api.trials.set("t1", { providerId: okta.id, by: ADMIN_ID, done: false });
    api.trialAnswer = () => ({ status: "failed", failure: "cancelled", problem: null });
    vi.stubGlobal("fetch", api.fetch);
    const app = createNoviApp({
      history: createMemoryHistory({
        initialEntries: [`/admin/sign-in/${okta.id}#trial=state%3Dt1`],
      }),
      retry: false,
    });
    onTestFinished(() => app.close());
    render(
      <StrictMode>
        <NoviApp app={app} />
      </StrictMode>,
    );
    expect(await screen.findByText("Signing in with Okta was cancelled.")).toBeTruthy();
    expect(api.callsTo("POST", /\/trial\/complete$/)).toHaveLength(1);
  });

  it("says why a trial did not sign anyone in", async () => {
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    openApp(`/admin/sign-in/${okta.id}?trial-failed=other-browser`, api);
    expect(
      await screen.findByText(
        "That sign-in was started in another browser or window. Start again here.",
      ),
    ).toBeTruthy();
  });

  it("says what a trial found wrong with what came back", async () => {
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    api.trials.set("t1", {
      providerId: okta.id,
      by: "01a24000-0000-7000-8000-000000000a01",
      done: false,
    });
    api.trialAnswer = () => ({
      status: "failed",
      failure: "invalid-response",
      problem: "audience",
    });
    openApp(`/admin/sign-in/${okta.id}#trial=state%3Dt1`, api);
    expect(
      await screen.findByText(
        "Okta answered in a way Novi cannot trust, so you are not signed in. Tell an administrator. The ID token is for another client. Check the client ID.",
      ),
    ).toBeTruthy();
  });
});

describe("requiring single sign-on", () => {
  it("is offered only to someone signed in through a provider that is on", async () => {
    const api = new FakeSignInNovi();
    api.addProvider({ name: "Okta", enabled: true });
    openApp("/admin/sign-in", api);
    const toggle = await screen.findByRole("switch", { name: /Require single sign-on/ });
    expect(toggle).toHaveProperty("disabled", true);
    expect(
      screen.getByText("Sign in through a provider that is on first, so you know it works."),
    ).toBeTruthy();
  });

  it("says who could not sign in before it is turned on", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta", enabled: true });
    api.sessionThrough = okta.id;
    api.stranded = [
      { id: "01a24000-0000-7000-8000-000000000d01", name: "Bo", email: "bo@example.com" },
    ];
    openApp("/admin/sign-in", api);
    await user.click(await screen.findByRole("switch", { name: /Require single sign-on/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Require single sign-on?" });
    expect(
      within(dialog).getByText(
        "Password sign-in, invitation links, and reset links stop for everyone. 1 person could not sign in: Bo.",
      ),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Require single sign-on" }));
    await waitFor(() => expect(api.required).toBe(true));
    const [sent] = api.callsTo("PATCH", /sign-in-settings$/);
    expect(sent?.body).toEqual({ revision: 0, required: true });
    expect(await screen.findByText("1 person cannot sign in")).toBeTruthy();
  });

  it("says the server's words when someone else changed it first", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta", enabled: true });
    api.sessionThrough = okta.id;
    openApp("/admin/sign-in", api);
    const toggle = await screen.findByRole("switch", { name: /Require single sign-on/ });
    api.settingsRevision = 5;
    await user.click(toggle);
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Require single sign-on" }));
    expect(
      await within(dialog).findByText("Someone changed this setting since you read it."),
    ).toBeTruthy();
    expect(api.required).toBe(false);
  });
});

describe("access", () => {
  it("tells someone who may not administer sign-in so, and asks for nothing", async () => {
    const api = new FakeSignInNovi();
    api.isAdmin = false;
    openApp("/admin/sign-in", api);
    expect(await screen.findByRole("heading", { name: /You don't have access/ })).toBeTruthy();
    expect(api.callsTo("GET", /sign-in-providers/)).toHaveLength(0);
  });
});
