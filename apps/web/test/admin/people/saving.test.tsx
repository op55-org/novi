import { type DataGrant, EVERYONE_GROUP_ID } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toastSaying } from "../../toast.ts";
import { openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";
import { choose, warehouse } from "./helpers.ts";

/**
 * How saves behave on the people, groups, permissions, and settings
 * screens when answers come late, out of order, or not at all, and when
 * someone else saves meanwhile. The fake refuses what the server refuses.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;

/** Reads everything again, as the page does in the background, and lets the screen take the answers. */
async function readAgain(queryClient: QueryClient) {
  await act(() => queryClient.invalidateQueries());
  // The cache tells the screen on a later tick.
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
}

/** Someone else changes Everyone's grant on the whole source, as a save from another screen does. */
function someoneElseSaves(api: FakePeopleNovi, sourceId: string, level: DataGrant["level"]) {
  const held = api.dataGrants.get(sourceId);
  if (!held) throw new Error("No grants");
  api.dataGrants.set(sourceId, {
    revision: held.revision + 1,
    grants: held.grants.map((grant) =>
      grant.groupId === EVERYONE_GROUP_ID && grant.scope.kind === "source"
        ? { ...grant, level }
        : grant,
    ),
  });
}

describe("a draft keeps the revision it was started from", () => {
  it("follows a new read without changes, and meets the conflict with them", async () => {
    const user = userEvent.setup();
    const { api, source } = warehouse();
    const { queryClient } = openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });

    someoneElseSaves(api, source.id, "query");
    await readAgain(queryClient);
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "What Everyone may do on Warehouse" }).textContent,
      ).toBe("can build questions"),
    );

    await choose(user, "What Analysts may do on Warehouse", "can see saved questions");
    someoneElseSaves(api, source.id, "none");
    await readAgain(queryClient);
    // The draft is still what it was: the page read again, the draft did not move.
    expect(
      screen.getByRole("combobox", { name: "What Everyone may do on Warehouse" }).textContent,
    ).toBe("can build questions");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));

    expect(
      await screen.findByRole("dialog", { name: "Someone else saved these permissions" }),
    ).toBeTruthy();
    expect(api.callsTo("PUT", /permissions\/data/).at(-1)?.body?.revision).toBe(1);
    expect(api.dataGrants.get(source.id)?.revision).toBe(2);
  });

  it("asks before a person's form saves over what someone else changed", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const { queryClient } = openApp(`/admin/people/${mia.id}`, api);
    await screen.findByRole("textbox", { name: "Name" });

    // Without changes, the form shows what the page reads again.
    api.changePerson(mia, { name: "Mia Horvat Novak" });
    await readAgain(queryClient);
    await waitFor(() => expect(field("Name").value).toBe("Mia Horvat Novak"));

    await user.clear(field("Name"));
    await user.type(field("Name"), "Mia H.");
    api.changePerson(mia, { email: "mia.horvat@example.com" });
    await readAgain(queryClient);
    expect(field("Email").value).toBe("mia@example.com");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    // The save names the revision the changes started from; the server refuses it.
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed Mia Horvat Novak",
    });
    expect(api.callsTo("PATCH", /users/).map((call) => call.body)).toEqual([
      { revision: 2, name: "Mia H." },
    ]);
    expect(mia.name).toBe("Mia Horvat Novak");
    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(field("Email").value).toBe("mia.horvat@example.com");
    expect(field("Name").value).toBe("Mia H.");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PATCH", /users/)).toHaveLength(2));
    expect(api.callsTo("PATCH", /users/)[1]?.body).toEqual({ revision: 3, name: "Mia H." });
    expect(mia).toMatchObject({ name: "Mia H.", email: "mia.horvat@example.com" });
  });

  it("keeps a blank typed after a person's name as it takes a newer read, but not over a new name", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia", email: "mia@example.com" });
    const { queryClient } = openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " ");
    api.changePerson(mia, { email: "mia.horvat@example.com" });
    await readAgain(queryClient);
    await waitFor(() => expect(field("Email").value).toBe("mia.horvat@example.com"));
    expect(field("Name").value).toBe("Mia ");
    // A blank alone changes nothing, so a name given elsewhere is taken and not undone.
    api.changePerson(mia, { name: "Mia Horvat" });
    await readAgain(queryClient);
    await waitFor(() => expect(field("Name").value).toBe("Mia Horvat"));
  });

  it("keeps a blank typed after the site's name as it takes a newer read, but not over a new name", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const { queryClient } = openApp("/admin/settings", api);
    await user.type(await screen.findByRole("textbox", { name: "Site name" }), " ");
    api.changeSettings({ weekStart: 0 });
    await readAgain(queryClient);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Weeks start on" }).textContent).toBe("Sunday"),
    );
    expect(field("Site name").value).toBe("Novi ");
    api.changeSettings({ siteName: "Adriatic BI" });
    await readAgain(queryClient);
    await waitFor(() => expect(field("Site name").value).toBe("Adriatic BI"));
  });

  it("keeps an attribute someone else removed removed, unless kept on purpose", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({
      name: "Mia Horvat",
      email: "mia@example.com",
      attributes: { region: "EMEA", team: "North" },
    });
    openApp(`/admin/people/${mia.id}`, api);
    await user.clear(await screen.findByRole("textbox", { name: "Name" }));
    await user.type(field("Name"), "Mia H.");
    // Another administrator removes team meanwhile.
    api.changePerson(mia, { attributes: { region: "EMEA" } });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const conflict = await screen.findByRole("dialog", { name: "Someone else changed Mia Horvat" });
    expect(mia.attributes).toEqual({ region: "EMEA" });
    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(screen.queryByRole("textbox", { name: "Name of team" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PATCH", /users/)).toHaveLength(2));
    expect(api.callsTo("PATCH", /users/)[1]?.body).toEqual({ revision: 2, name: "Mia H." });
    expect(mia.attributes).toEqual({ region: "EMEA" });
  });

  it("asks before the settings save over what someone else changed", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const { queryClient } = openApp("/admin/settings", api);
    await screen.findByRole("textbox", { name: "Site name" });
    await user.clear(field("Site name"));
    await user.type(field("Site name"), "Adriatic BI");
    api.changeSettings({ weekStart: 0 });
    await readAgain(queryClient);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed the settings",
    });
    expect(api.callsTo("PATCH", /settings/).map((call) => call.body)).toEqual([
      { revision: 0, siteName: "Adriatic BI" },
    ]);
    expect(api.settings.siteName).toBe("Novi");
    await user.click(within(conflict).getByRole("button", { name: "Discard my changes" }));
    expect(field("Site name").value).toBe("Novi");
    expect(screen.getByRole("combobox", { name: "Weeks start on" }).textContent).toBe("Sunday");
  });

  it("puts a changed setting on top of what someone else changed, and saves only that", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/settings", api);
    await user.clear(await screen.findByRole("textbox", { name: "Site name" }));
    await user.type(field("Site name"), "Adriatic BI");
    api.changeSettings({ weekStart: 0 });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed the settings",
    });
    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(field("Site name").value).toBe("Adriatic BI");
    expect(screen.getByRole("combobox", { name: "Weeks start on" }).textContent).toBe("Sunday");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.settings.siteName).toBe("Adriatic BI"));
    expect(api.callsTo("PATCH", /settings/).at(-1)?.body).toEqual({
      revision: 1,
      siteName: "Adriatic BI",
    });
    expect(api.settings.weekStart).toBe(0);
  });
});

describe("Escape drops an edit", () => {
  it("renames nothing when Escape closes the rename", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    openApp(`/admin/groups/${support.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename “Support”" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Helpdesk");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.callsTo("PATCH", /groups/)).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Support", level: 1 })).toBeTruthy();
  });

  it("adds no row condition when Escape closes its editor", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    openApp("/admin/permissions", api);
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Country" }));
    await user.type(within(editor).getByRole("combobox", { name: "Attribute" }), "country");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Limit rows" })).toBeNull());
    expect(screen.queryByRole("region", { name: "Changes not saved" })).toBeNull();
    expect(screen.queryByText("only rows where")).toBeNull();
  });
});

describe("one save at a time for each thing, each with its own answer", () => {
  it("removes two members whose answers come out of order, one failing, with a Retry that works", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" }, ["Support"]);
    api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Support"]);
    api.interrupts.push({
      method: "DELETE",
      path: new RegExp(`/members/${mia.id}$`),
      answer: () => refuse(503, "unavailable", "The database is busy. Try again in a moment."),
    });
    const deletes = api.hold("DELETE", /\/members\//);
    openApp(`/admin/groups/${support.id}`, api);
    const members = await screen.findByRole("table", { name: "Members of Support" });
    const removeMia = () =>
      within(members).getByRole("button", { name: "Remove Mia Horvat from Support" });

    await user.click(removeMia());
    await user.click(removeMia());
    await user.click(
      within(members).getByRole("button", { name: "Remove Lena Kovač from Support" }),
    );
    await waitFor(() => expect(deletes.count()).toBe(2));
    expect(api.callsTo("DELETE", /\/members\//)).toHaveLength(2);

    // Lena's answer comes first; Mia's is still on its way.
    act(() => deletes.release(1));
    expect(await screen.findByText("Removed Lena Kovač from Support")).toBeTruthy();
    await waitFor(() => expect(within(members).queryByText("Lena Kovač")).toBeNull());
    expect(removeMia().getAttribute("aria-busy")).toBe("true");

    act(() => deletes.end());
    expect(await screen.findByText("Novi could not remove Mia Horvat")).toBeTruthy();
    await waitFor(() => expect(removeMia().getAttribute("aria-busy")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(toastSaying("Removed Mia Horvat from Support"))).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "No one is in Support yet" })).toBeTruthy();
  });
});

describe("a working button does nothing when pressed again", () => {
  it("invites once when Enter is held down", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const posts = api.hold("POST", /^\/api\/v1\/users$/);
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite someone" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Guest Visitor");
    await user.type(
      within(dialog).getByRole("textbox", { name: "Email" }),
      "guest@example.com{Enter}{Enter}{Enter}",
    );
    await waitFor(() => expect(posts.count()).toBe(1));
    act(() => posts.end());
    expect(await within(dialog).findByRole("textbox", { name: "Invitation link" })).toBeTruthy();
    expect(api.callsTo("POST", /^\/api\/v1\/users$/)).toHaveLength(1);
  });

  it("saves a person once when the form is sent twice", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const patches = api.hold("PATCH", /\/users\//);
    openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak{Enter}{Enter}");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches.count()).toBe(1));
    act(() => patches.end());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /\/users\//)).toHaveLength(1);
  });

  it("saves permissions once when Save is pressed twice", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    const puts = api.hold("PUT", /permissions\/data/);
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.dblClick(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(puts.count()).toBe(1));
    act(() => puts.end());
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Changes not saved" })).toBeNull(),
    );
    expect(api.callsTo("PUT", /permissions\/data/)).toHaveLength(1);
  });
});

describe("what was confirmed is what is done", () => {
  it("keeps a change made while a save was on its way as a change", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const patches = api.hold("PATCH", /\/users\//);
    openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches.count()).toBe(1));

    await user.clear(field("Email"));
    await user.type(field("Email"), "mia.novak@example.com");
    act(() => patches.end());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /\/users\//)[0]?.body).toEqual({
      revision: 1,
      name: "Mia Horvat Novak",
    });
    expect(field("Email").value).toBe("mia.novak@example.com");
    expect(mia.email).toBe("mia@example.com");
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
  });

  it("keeps putting a person's field back while its save is on its way as a change", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const patches = api.hold("PATCH", /\/users\//);
    openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches.count()).toBe(1));

    // Put back while the save is on its way: the answer must not undo that.
    await user.clear(field("Name"));
    await user.type(field("Name"), "Mia Horvat");
    act(() => patches.end());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(mia.name).toBe("Mia Horvat Novak");
    expect(field("Name").value).toBe("Mia Horvat");
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await user.click(save);
    await waitFor(() => expect(api.callsTo("PATCH", /\/users\//)).toHaveLength(2));
    expect(api.callsTo("PATCH", /\/users\//)[1]?.body).toEqual({
      revision: 2,
      name: "Mia Horvat",
    });
  });

  it("keeps putting a setting back while its save is on its way as a change", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const patches = api.hold("PATCH", /settings/);
    openApp("/admin/settings", api);
    await user.clear(await screen.findByRole("textbox", { name: "Site name" }));
    await user.type(field("Site name"), "Adriatic BI");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches.count()).toBe(1));
    await user.clear(field("Site name"));
    await user.type(field("Site name"), "Novi");
    act(() => patches.end());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.settings.siteName).toBe("Adriatic BI");
    expect(field("Site name").value).toBe("Novi");
    expect(
      (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("sends nothing more once the person chose to leave", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.group("Finance");
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const patches = api.hold("PATCH", /\/users\//);
    openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak");
    await user.click(screen.getByRole("combobox", { name: "Add to a group" }));
    await user.click(await screen.findByRole("option", { name: "Finance" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches.count()).toBe(1));

    const [people] = screen.getAllByRole("link", { name: "People" });
    if (!people) throw new Error("No link to People");
    await user.click(people);
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    expect(await screen.findByRole("heading", { name: "People", level: 1 })).toBeTruthy();
    act(() => patches.end());
    // One request carried the name and the group: it is said to have been made, and nothing more is sent.
    expect(await screen.findByText(toastSaying("Saved Mia Horvat Novak"))).toBeTruthy();
    expect(api.callsTo("PATCH", /\/users\//)).toHaveLength(1);
  });
});

describe("leaving while a save is with the server", () => {
  type User = ReturnType<typeof userEvent.setup>;
  const saves: {
    what: string;
    path: (api: FakePeopleNovi) => string;
    method: string;
    route: RegExp;
    change: (user: User) => Promise<void>;
    /** Takes the change back by hand. */
    back: (user: User) => Promise<void>;
    lost: string;
    /** Said on the page they went to, once it ended. */
    saved: string;
    failed: string;
    /** The address Open goes to. */
    opens: RegExp;
  }[] = [
    {
      what: "a person",
      path: (api) =>
        `/admin/people/${api.addPerson({ name: "Mia Horvat", email: "mia@example.com" }).id}`,
      method: "PATCH",
      route: /\/users\//,
      change: async (user) =>
        user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak"),
      back: async (user) => user.type(field("Name"), "{Backspace>6/}"),
      lost: "Your changes to Mia Horvat will be lost.",
      saved: "Saved Mia Horvat Novak",
      failed: "Novi could not save Mia Horvat",
      opens: /^\/admin\/people\/0/,
    },
    {
      what: "the settings",
      path: () => "/admin/settings",
      method: "PATCH",
      route: /\/settings$/,
      change: async (user) =>
        user.type(await screen.findByRole("textbox", { name: "Site name" }), " BI"),
      back: async (user) => user.type(field("Site name"), "{Backspace>3/}"),
      lost: "Your changes to the settings will be lost.",
      saved: "Saved the settings",
      failed: "Novi could not save the settings",
      opens: /^\/admin\/settings$/,
    },
    {
      what: "what agents may do",
      path: () => "/admin/agents",
      method: "PUT",
      route: /\/agents\/settings$/,
      change: async (user) =>
        user.click(await screen.findByRole("switch", { name: "Agents may connect" })),
      back: async (user) => user.click(screen.getByRole("switch", { name: "Agents may connect" })),
      lost: "Your changes to the settings will be lost.",
      saved: "Saved the settings for agents",
      failed: "Novi could not save the settings for agents",
      opens: /^\/admin\/agents$/,
    },
  ];
  /** Opens a page, changes it, and leaves it for Groups while its save is held. */
  async function left({ path, method, route, change }: (typeof saves)[number], refused: boolean) {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const app = openApp(path(api), api);
    await change(user);
    if (refused) {
      const answer = () => refuse(403, "forbidden", "Only administrators can do this.");
      api.interrupts.push({ method, path: route, answer });
    }
    const held = api.hold(method, route);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await screen.findByRole("heading", { name: "Groups", level: 1 });
    act(() => held.end());
    return { user, app };
  }

  it.each(saves)(
    "says that $what may still be saved, and before that that it is lost",
    async ({ path, method, route, change, lost }) => {
      const user = userEvent.setup();
      const api = new FakePeopleNovi();
      const app = openApp(path(api), api);
      await change(user);
      const leave = () => void app.router.navigate({ to: "/admin/groups" });

      act(leave);
      const before = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
      expect(before.textContent).toContain(lost);
      await user.click(within(before).getByRole("button", { name: "Cancel" }));

      const held = api.hold(method, route);
      await user.click(await screen.findByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(held.count()).toBe(1));
      act(leave);
      const during = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
      expect(during.textContent).toContain("The save you sent may still finish.");
      expect(during.textContent).not.toContain(lost);

      // The answer comes while it asks: there is nothing left to lose, and the page goes.
      act(() => held.end());
      await waitFor(() => expect(app.router.state.location.pathname).toBe("/admin/groups"));
    },
  );

  it.each(saves)(
    "asks when the change to $what was taken back since it was sent",
    async ({ path, method, route, change, back }) => {
      const user = userEvent.setup();
      const api = new FakePeopleNovi();
      const app = openApp(path(api), api);
      await change(user);
      const held = api.hold(method, route);
      await user.click(await screen.findByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(held.count()).toBe(1));
      await back(user);
      act(() => void app.router.navigate({ to: "/admin/groups" }));
      await screen.findByRole("alertdialog", { name: "Leave while saving?" });

      // Saved as it was sent: what was taken back since is a change of it, and leaving loses that.
      act(() => held.end());
      await screen.findByRole("alertdialog", { name: "Leave without saving?" });
      expect(app.router.state.location.pathname).not.toBe("/admin/groups");
    },
  );

  it.each(saves)("tells who left $what that it was saved, with a way back", async (each) => {
    const { user, app } = await left(each, false);
    expect(await screen.findByText(toastSaying(each.saved))).toBeTruthy();
    expect(app.router.state.location.pathname).toBe("/admin/groups");
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(app.router.state.location.pathname).toMatch(each.opens));
  });

  it.each(saves)("tells who left $what that it was refused, and why", async (each) => {
    const { app } = await left(each, true);
    expect(await screen.findByText(toastSaying(each.failed))).toBeTruthy();
    expect(screen.getByText("Only administrators can do this.")).toBeTruthy();
    expect(app.router.state.location.pathname).toBe("/admin/groups");
  });

  it("asks and tells the same of permissions", async () => {
    const user = userEvent.setup();
    const { api, source } = warehouse();
    const app = openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Everyone may do on Warehouse", "can build questions");
    const before = api.dataGrants.get(source.id)?.revision ?? 0;
    const held = api.hold("PUT", /permissions\/data/);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await screen.findByRole("heading", { name: "Groups", level: 1 });
    act(() => held.end());
    expect(await screen.findByText(toastSaying("Saved the permissions on Warehouse"))).toBeTruthy();
    expect(api.dataGrants.get(source.id)?.revision).toBe(before + 1);
  });

  it("reads again what a save left on its way may have changed", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const held = api.hold("PATCH", /\/settings$/);
    const app = openApp("/admin/settings", api);
    await user.type(await screen.findByRole("textbox", { name: "Site name" }), " BI");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/admin/groups"));

    act(() => void app.router.navigate({ to: "/admin/settings" }));
    await waitFor(() => expect(field("Site name").value).toBe("Novi BI"));
  });
});

describe("an edit that failed to save is not lost", () => {
  it("keeps a person's changes when their save fails, and saves them whole again", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const finance = api.group("Finance");
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    api.interrupts.push({
      method: "PATCH",
      path: /\/users\//,
      answer: () => refuse(503, "unavailable", "The database is busy. Try again in a moment."),
    });
    openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak");
    await user.click(screen.getByRole("combobox", { name: "Add to a group" }));
    await user.click(await screen.findByRole("option", { name: "Finance" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("The database is busy. Try again in a moment.")).toBeTruthy();
    expect(mia.name).toBe("Mia Horvat");
    expect(field("Name").value).toBe("Mia Horvat Novak");
    expect(screen.getByRole("button", { name: "Remove from Finance" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.callsTo("PATCH", /\/users\//).map((call) => call.body)).toEqual([
      { revision: 1, name: "Mia Horvat Novak", groupIds: [finance.id] },
      { revision: 1, name: "Mia Horvat Novak", groupIds: [finance.id] },
    ]);
    expect(api.callsTo("PUT", /\/members\//)).toHaveLength(0);
    expect(mia.name).toBe("Mia Horvat Novak");
  });

  it("keeps permissions that failed to save when another data source is opened", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    api.addSource("Sales", [["deals", "id:integer"]]);
    api.interrupts.push({
      method: "PUT",
      path: /permissions\/data/,
      answer: () => refuse(503, "unavailable", "The database is busy. Try again in a moment."),
    });
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    expect(
      await within(review).findByText("The database is busy. Try again in a moment."),
    ).toBeTruthy();
    await user.click(within(review).getByRole("button", { name: "Cancel" }));

    await choose(user, "Data source", "Sales");
    const leave = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leave).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("1 change not saved")).toBeTruthy();
    expect(
      screen.getByRole("combobox", { name: "What Analysts may do on Warehouse" }).textContent,
    ).toBe("can build questions");
  });
});

describe("a read that fails in the background", () => {
  it("leaves the permissions being changed as they are", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    const { queryClient } = openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    api.interrupts.push({
      method: "GET",
      path: /permissions\/data/,
      answer: () => refuse(503, "unavailable", "The database is busy. Try again in a moment."),
    });
    await readAgain(queryClient);
    expect(screen.getByText("1 change not saved")).toBeTruthy();
    expect(screen.queryByText("Novi could not load the permissions on Warehouse")).toBeNull();
  });

  it("leaves a person's form as it is", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const { queryClient } = openApp(`/admin/people/${mia.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Novak");
    api.interrupts.push({
      method: "GET",
      path: /\/users\//,
      answer: () => refuse(503, "unavailable", "The database is busy. Try again in a moment."),
    });
    await readAgain(queryClient);
    expect(field("Name").value).toBe("Mia Horvat Novak");
    expect(screen.queryByText("Novi could not load this person")).toBeNull();
  });
});

describe("a long list keeps its rows reachable by Tab", () => {
  it("shows more from the keyboard, and keeps focus at the end of the list", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    for (let index = 0; index < 55; index++) {
      api.addPerson({
        name: `Person ${String(index).padStart(2, "0")}`,
        email: `person${index}@example.com`,
      });
    }
    openApp("/admin/people", api);
    const table = await screen.findByRole("table", { name: "People" });
    expect(within(table).getAllByRole("rowheader")).toHaveLength(50);

    screen.getByRole("button", { name: "Show more" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(within(table).getAllByRole("rowheader")).toHaveLength(56));
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(
      within(table).getByRole("button", { name: "Actions for Person 54" }),
    );
  });
});

it("explains how to replace an invitation before changing its address", async () => {
  const user = userEvent.setup();
  const api = new FakePeopleNovi();
  const mia = api.addPerson({ name: "Mia", email: "mia@example.com", hasPassword: false });
  openApp(`/admin/people/${mia.id}`, api);
  const address = await screen.findByRole("textbox", { name: "Email" });
  await user.clear(address);
  await user.type(address, "new@example.com");
  expect(screen.getByText(/ends the invitation.*New invitation link/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mia.email).toBe("new@example.com"));
  expect(await screen.findByRole("button", { name: "New invitation link" })).toBeTruthy();
  // The next step stays once the form has nothing left to save.
  expect(await screen.findByText("Choose New invitation link and share it with Mia.")).toBeTruthy();
  expect(screen.queryByText(/ends the invitation/)).toBeNull();
});

it("says that someone with a password signs in again before reports reach a new address", async () => {
  const user = userEvent.setup();
  const api = new FakePeopleNovi();
  const mia = api.addPerson({ name: "Mia", email: "mia@example.com" });
  openApp(`/admin/people/${mia.id}`, api);
  const save = async (field: string, text: string) => {
    const box = await screen.findByRole("textbox", { name: field });
    await user.clear(box);
    await user.type(box, text);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
  };
  await save("Name", "Mia Horvat");
  await waitFor(() => expect(mia.name).toBe("Mia Horvat"));
  expect(screen.queryByText(/Reports wait/)).toBeNull();
  await save("Email", "new@example.com");
  await screen.findByText("Reports wait until Mia Horvat signs in again with this address.");
  expect(screen.queryByText(/invitation/)).toBeNull();
});

it("offers no next step for an address where the person cannot sign in", async () => {
  const user = userEvent.setup();
  const api = new FakePeopleNovi();
  const mia = api.addPerson({
    name: "Mia",
    email: "mia@example.com",
    hasPassword: false,
    active: false,
  });
  openApp(`/admin/people/${mia.id}`, api);
  const address = await screen.findByRole("textbox", { name: "Email" });
  await user.clear(address);
  await user.type(address, "new@example.com");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mia.email).toBe("new@example.com"));
  expect(screen.queryByRole("button", { name: "New invitation link" })).toBeNull();
  await waitFor(() => expect(screen.queryByText(/invitation/)).toBeNull());
});
