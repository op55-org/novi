import { settingsRoutes } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiQuery } from "../../../src/api/index.ts";
import { openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("settings", () => {
  it("changes the site's name, its time zone, and the day weeks start, and saves only those", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);

    const name = await screen.findByRole("textbox", { name: "Site name" });
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.clear(name);
    await user.type(name, "Adriatic BI");
    await user.click(screen.getByRole("combobox", { name: "Time zone" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Search time zones" }),
      "podgorica",
    );
    await user.click(await screen.findByRole("option", { name: "Europe/Podgorica" }));
    await user.click(screen.getByRole("combobox", { name: "Weeks start on" }));
    await user.click(await screen.findByRole("option", { name: "Sunday" }));
    await user.click(save);

    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /^\/api\/v1\/settings$/).at(-1)?.body).toEqual({
      revision: 0,
      siteName: "Adriatic BI",
      reportTimeZone: "Europe/Podgorica",
      weekStart: 0,
    });
    // The site's name is in the browser's title from now on.
    await waitFor(() => expect(document.title).toBe("Settings · Adriatic BI"));
    expect(
      (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows the values a question may combine from several data sources, which it does not change", async () => {
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const label = await screen.findByText("Values combined from several data sources");
    expect(label.nextElementSibling?.textContent).toBe("100,000");
    expect(screen.queryByRole("spinbutton", { name: /combined/i })).toBeNull();
  });

  it("says how many rows make a table large, and the period one opens on", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const rows = await screen.findByRole("group", { name: "Rows of a large table" });
    const count = within(rows).getByRole("spinbutton", { name: "Rows" }) as HTMLInputElement;
    expect(count.value).toBe("10000000");
    const period = screen.getByRole("group", { name: "A large table opens on the previous" });
    const amount = within(period).getByRole("spinbutton", { name: "How many" });
    expect((amount as HTMLInputElement).value).toBe("30");
    const unit = within(period).getByRole("combobox", { name: "Unit" });
    expect(unit.textContent).toContain("days");

    // Neither is sent while it is empty.
    await user.clear(count);
    await user.clear(amount);
    const save = screen.getByRole("button", { name: "Save changes" });
    await user.click(save);
    expect(within(rows).getByText("A number of rows is needed.")).toBeTruthy();
    expect(within(period).getByText("A number is needed.")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);

    await user.type(count, "250000");
    await user.type(amount, "3");
    await user.click(unit);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "days",
      "weeks",
      "months",
      "quarters",
      "years",
    ]);
    await user.click(screen.getByRole("option", { name: "months" }));
    await user.click(save);
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      largeTableRows: 250_000,
      largeTablePeriod: { amount: 3, unit: "month" },
    });
  });

  it.each([
    ["1.5", "Type a whole number, like 1000."],
    ["25k", "Type the number with digits only, like 1000."],
    ["1 2", "Type the number with digits only, like 1000."],
  ])("does not save %s rows as part of them", async (typed, why) => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const count = await screen.findByRole("spinbutton", { name: "Rows" });
    await user.clear(count);
    await user.type(count, `${typed}{Enter}`);
    const rows = screen.getByRole("group", { name: "Rows of a large table" });
    expect(within(rows).getByRole("alert").textContent).toBe(why);
    // Another change does not carry it along.
    await user.type(screen.getByRole("textbox", { name: "Site name" }), "!");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(document.activeElement).toBe(count);
    expect((count as HTMLInputElement).value).toBe(typed);
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
    await user.clear(count);
    await user.type(count, "25000{Enter}");
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      siteName: "Novi!",
      largeTableRows: 25_000,
    });
  });

  it("leaves the other pages the settings everyone reads, without the rows of a large table", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const { queryClient } = openApp("/admin/settings", api);
    await user.type(await screen.findByRole("textbox", { name: "Site name" }), "!");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    const shared = queryClient.getQueryData(apiQuery(settingsRoutes.get).queryKey);
    expect(shared).toMatchObject({ siteName: "Novi!", revision: 1 });
    expect(shared).not.toHaveProperty("largeTableRows");
    // Only this page asks for them all.
    expect(api.callsTo("GET", /settings\/all$/).length).toBeGreaterThan(0);
  });

  it("says the whole of the period, and holds each unit to its own limit", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const period = await screen.findByRole("group", {
      name: "A large table opens on the previous",
    });
    expect(within(period).getByText("and today")).toBeTruthy();
    const amount = within(period).getByRole("spinbutton", { name: "How many" });
    await user.clear(amount);
    await user.type(amount, "3.5{Enter}");
    expect(within(period).getByRole("alert").textContent).toBe("Type a whole number, like 1000.");
    await user.clear(amount);
    await user.type(amount, "101");
    await user.click(within(period).getByRole("combobox", { name: "Unit" }));
    await user.click(screen.getByRole("option", { name: "years" }));
    expect(within(period).getByText("and this year")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(within(period).getByText("At most 100 years.")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
    await user.clear(amount);
    await user.type(amount, "100{Enter}");
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      largeTablePeriod: { amount: 100, unit: "year" },
    });
  });

  it("counts no table as large, and then has no period to say", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const none = await screen.findByRole("checkbox", { name: "No table is large" });
    await user.clear(screen.getByRole("spinbutton", { name: "How many" }));
    await user.click(none);
    expect(screen.queryByRole("group", { name: "A large table opens on the previous" })).toBeNull();
    // The period left empty is not shown, and does not stand in the way.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      largeTableRows: null,
    });
    await user.click(none);
    expect((screen.getByRole("spinbutton", { name: "Rows" }) as HTMLInputElement).value).toBe(
      "10000000",
    );
  });

  it("says which version of Novi the server is", async () => {
    openApp("/admin/settings", new FakePeopleNovi());
    const label = await screen.findByText("Version");
    expect(label.nextElementSibling?.textContent).toBe("9.8.7");
  });

  it("is as usable when the server does not say its version", async () => {
    const api = new FakePeopleNovi();
    api.interrupts.push({
      method: "GET",
      path: /settings\/release/,
      answer: () => refuse(500, "internal", "Something went wrong on the server."),
    });
    openApp("/admin/settings", api);
    expect(await screen.findByRole("textbox", { name: "Site name" })).toBeTruthy();
    await waitFor(() => expect(api.callsTo("GET", /settings\/release/)).not.toHaveLength(0));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps runs and the audit trail for the days given, or everything", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const runs = await screen.findByRole("group", { name: "Runs kept (days)" });
    const audit = screen.getByRole("group", { name: "Audit trail kept (days)" });
    const runDays = within(runs).getByRole("spinbutton", { name: "Days" }) as HTMLInputElement;
    expect(runDays.value).toBe("90");
    expect(
      (within(audit).getByRole("spinbutton", { name: "Days" }) as HTMLInputElement).value,
    ).toBe("730");
    await user.clear(runDays);
    await user.type(runDays, "30");
    await user.click(within(audit).getByRole("checkbox", { name: "Keep everything" }));
    expect(
      (within(audit).getByRole("spinbutton", { name: "Days" }) as HTMLInputElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /^\/api\/v1\/settings$/).at(-1)?.body).toEqual({
      revision: 0,
      runsKeptDays: 30,
      auditKeptDays: null,
    });
    // Unchecking puts back the days it stood in for: a change from keeping everything.
    await user.click(within(audit).getByRole("checkbox", { name: "Keep everything" }));
    expect(
      (within(audit).getByRole("spinbutton", { name: "Days" }) as HTMLInputElement).value,
    ).toBe("730");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.callsTo("PATCH", /^\/api\/v1\/settings$/).at(-1)?.body).toEqual({
        revision: 1,
        auditKeptDays: 730,
      }),
    );
  });

  it("asks for days, the audit trail's at least 30, before sending them", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const runs = await screen.findByRole("group", { name: "Runs kept (days)" });
    const audit = screen.getByRole("group", { name: "Audit trail kept (days)" });
    await user.clear(within(runs).getByRole("spinbutton", { name: "Days" }));
    const auditDays = within(audit).getByRole("spinbutton", { name: "Days" });
    await user.clear(auditDays);
    await user.type(auditDays, "29");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(within(runs).getByText("A number of days is needed.")).toBeTruthy();
    expect(within(audit).getByText("At least 30 days.")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
    // Keeping everything needs no days.
    await user.click(within(runs).getByRole("checkbox", { name: "Keep everything" }));
    await user.clear(auditDays);
    await user.type(auditDays, "30");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      runsKeptDays: null,
      auditKeptDays: 30,
    });
  });

  it("asks before the trash deletes things for good sooner than it does, and saves what was asked about", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const trash = await screen.findByRole("group", { name: "Trash kept (days)" });
    const all = within(trash).getByRole("checkbox", { name: "Keep everything" });
    const days = within(trash).getByRole("spinbutton", { name: "Days" }) as HTMLInputElement;
    // Off until an administrator says otherwise, with a month ready behind it.
    expect((all as HTMLInputElement).checked).toBe(true);
    expect(days.disabled).toBe(true);
    await user.click(all);
    expect(days.value).toBe("30");

    const save = screen.getByRole("button", { name: "Save changes" });
    await user.click(save);
    let asked = await screen.findByRole("alertdialog", {
      name: "Delete what is in the trash after 30 days?",
    });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);

    await user.click(save);
    asked = await screen.findByRole("alertdialog", {
      name: "Delete what is in the trash after 30 days?",
    });
    await user.click(within(asked).getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      trashKeptDays: 30,
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // Keeping things longer, or for good, deletes nothing that would have stayed.
    await user.clear(days);
    await user.type(days, "60");
    await user.click(save);
    await waitFor(() =>
      expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
        revision: 1,
        trashKeptDays: 60,
      }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Sooner is asked about again.
    await user.clear(days);
    await user.type(days, "7");
    await user.click(save);
    expect(
      await screen.findByRole("alertdialog", {
        name: "Delete what is in the trash after 7 days?",
      }),
    ).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(2);
  });

  it("asks for a name, and shows the server's refusal beside what it refuses", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const name = await screen.findByRole("textbox", { name: "Site name" });
    await user.clear(name);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(screen.getByText("A name is needed.")).toBeTruthy();
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);

    api.interrupts.push({
      method: "PATCH",
      path: /settings/,
      answer: () =>
        refuse(400, "invalid-request", "The request is not valid.", {
          issues: [{ path: "body.siteName", message: "A name can be at most 255 characters." }],
        }),
    });
    await user.type(name, "Too long, says the server");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("A name can be at most 255 characters.")).toBeTruthy();
    expect(name.getAttribute("aria-invalid")).toBe("true");
  });

  it("keeps the time zone chosen when its save fails, says so, and saves it again", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const zone = await screen.findByRole("combobox", { name: "Time zone" });
    await user.click(zone);
    await user.type(await screen.findByRole("combobox", { name: "Search time zones" }), "tokyo");
    await user.click(await screen.findByRole("option", { name: "Asia/Tokyo" }));
    const message = "Something went wrong on the server. The error was logged with request id 7.";
    api.interrupts.push({
      method: "PATCH",
      path: /settings/,
      answer: () => refuse(500, "internal", message),
    });
    const save = screen.getByRole("button", { name: "Save changes" });
    await user.click(save);
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(screen.getByRole("combobox", { name: "Time zone" }).textContent).toContain("Asia/Tokyo");

    await user.click(save);
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.queryByText(message)).toBeNull();
    expect(api.callsTo("PATCH", /settings/).map((call) => call.body)).toEqual([
      { revision: 0, reportTimeZone: "Asia/Tokyo" },
      { revision: 0, reportTimeZone: "Asia/Tokyo" },
    ]);
  });

  it("says who can help to someone who may not change settings", async () => {
    const api = new FakePeopleNovi();
    api.interrupts.push({
      method: "GET",
      path: /^\/api\/v1\/me$/,
      answer: () => ({
        status: 200,
        body: {
          user: {
            id: "01a24000-0000-7000-8000-00000000a001",
            email: "ana@example.com",
            name: "Ana Novak",
            attributes: {},
            personalCollectionId: "01a24000-0000-7000-8000-00000000c001",
            lastSignInAt: null,
          },
          groups: [],
          isAdmin: false,
          can: {
            manageDataSources: true,
            managePeople: false,
            managePermissions: false,
            manageSettings: false,
          },
          delivery: false,
          sessionExpiresAt: "2026-12-12T10:00:00.000Z",
          signIn: { canChangePassword: true, password: true, providers: [], sessionProvider: null },
        },
      }),
    });
    openApp("/admin/settings", api);
    expect(
      await screen.findByRole("heading", { name: "You don't have access to settings" }),
    ).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Site name" })).toBeNull();
  });
});

describe("the instance's street map", () => {
  it("drops just the field being edited on Escape without saving", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    await user.click(await screen.findByRole("checkbox", { name: /Use a street map/ }));
    await user.click(screen.getByRole("button", { name: "Fill in OpenStreetMap" }));
    await user.click(screen.getByText("Advanced options"));
    const credit = screen.getByLabelText("Credit") as HTMLInputElement;
    await user.clear(credit);
    await user.type(credit, "Keep this");
    for (const label of [
      "Tile address",
      "Credit link",
      "Tile address for dark mode",
      "Subdomains for {s}",
      "Deepest zoom",
      "Credit",
    ]) {
      const field = screen.getByLabelText(label) as HTMLInputElement;
      const original = field.value;
      await user.clear(field);
      await user.type(field, "7{Escape}");
      expect(field.value).toBe(original);
      expect(credit.value).toBe("Keep this");
    }
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
  });

  it("keeps advanced choices open after correction and shows a refused test address by the field", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.changeSettings({
      baseMap: {
        version: 1,
        tiles: "https://tiles.example/{z}/{x}/{y}",
        attribution: { text: "Example", url: "https://example.org" },
      },
    });
    openApp("/admin/settings", api);
    const advanced = await screen.findByText("Advanced options");
    await user.click(advanced);
    const dark = screen.getByLabelText("Tile address for dark mode");
    await user.type(dark, "invalid");
    await user.click(advanced);
    const save = screen.getByRole("button", { name: "Save changes" });
    await user.click(save);
    expect(dark.closest("details")?.open).toBe(true);
    await user.click(advanced);
    await user.click(save);
    expect(dark.closest("details")?.open).toBe(true);
    await user.clear(dark);
    expect(dark.closest("details")?.open).toBe(true);
    const tiles = screen.getByLabelText("Tile address");
    await user.paste("http://127.0.0.1:3187/{z}/{x}/{y}");
    await user.click(advanced);
    await user.click(save);
    await screen.findByText(/NOVI_BASE_MAP_LOOPBACK_HTTP/);
    expect(dark.closest("details")?.open).toBe(true);
    expect(dark.getAttribute("aria-invalid")).toBe("true");
    expect(tiles.getAttribute("aria-invalid")).toBeNull();
    await user.clear(dark);
    await user.clear(tiles);
    await user.paste("http://127.0.0.1:3186/{z}/{x}/{y}");
    await user.click(save);
    await screen.findByText(/NOVI_BASE_MAP_LOOPBACK_HTTP/);
    expect(tiles.getAttribute("aria-invalid")).toBe("true");
    expect(api.settingsRevision).toBe(1);
    await user.clear(tiles);
    expect(screen.queryByText(/NOVI_BASE_MAP_LOOPBACK_HTTP/)).toBeNull();
  });

  it("starts off, checks addresses, fills a preset without saving it, then saves and removes it", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    const enabled = await screen.findByRole("checkbox", { name: /Use a street map/ });
    expect(screen.queryByLabelText("Tile address")).toBeNull();
    await user.click(enabled);
    const save = screen.getByRole("button", { name: "Save changes" });
    await user.click(save);
    expect(screen.getByLabelText("Tile address").getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Fill in OpenStreetMap" }));
    expect(api.callsTo("PATCH", /settings/)).toHaveLength(0);
    await user.click(save);
    await screen.findByText(/Saved. Reload/);
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 0,
      baseMap: {
        version: 1,
        tiles: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        attribution: {
          text: "© OpenStreetMap contributors",
          url: "https://www.openstreetmap.org/copyright",
        },
        maxZoom: 19,
        referrerPolicy: "origin",
      },
    });
    await user.click(enabled);
    await user.click(save);
    await waitFor(() =>
      expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({ revision: 1, baseMap: null }),
    );
  });
});
