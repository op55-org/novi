import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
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
