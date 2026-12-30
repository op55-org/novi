import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changedRows } from "../conflict.ts";
import { toastSaying } from "../toast.ts";
import { engine } from "./engines.ts";
import { FakeNovi, ok, openApp, refuse, savedSource } from "./harness.tsx";

/**
 * A data source's form holds to what the server holds: a draft keeps the
 * revision it was started from, test and save act on what was there when
 * Connect was pressed, and leaving ends what was pending.
 */

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

const created = (api: FakeNovi) => api.callsTo("POST", /^\/api\/v1\/datasources$/);
const tests = (api: FakeNovi) => api.callsTo("POST", /^\/api\/v1\/datasources\/test$/);
const patches = (api: FakeNovi) => api.callsTo("PATCH", /^\/api\/v1\/datasources\//);

function warehouse(api: FakeNovi) {
  const source = savedSource(engine("postgres"), {
    settings: { host: "db.internal", port: 5432, database: "shop", user: "reader", tls: "require" },
    secrets: { password: { set: true }, caCertificate: { set: false } },
  });
  api.seed(source);
  return source;
}

describe("a port that is not one", () => {
  it("is neither tested nor saved as the part of it that is a number", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    openApp(`/admin/datasources/${source.id}`, api);
    const port = await screen.findByRole("spinbutton", { name: /Port/ });
    await user.clear(port);
    await user.type(port, "54x");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(screen.getByText("Type the number with digits only, like 1000.")).toBeTruthy();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "!");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(document.activeElement).toBe(port);
    expect(api.callsTo("POST", /test/)).toHaveLength(0);
    expect(patches(api)).toHaveLength(0);
  });
});

it("keeps a blank typed after a word while the page reads the source again", async () => {
  const user = userEvent.setup();
  const api = new FakeNovi();
  const source = warehouse(api);
  const app = openApp(`/admin/datasources/${source.id}`, api);
  const field = (name: string | RegExp) =>
    screen.getByRole("textbox", { name }) as HTMLInputElement;
  await screen.findByRole("textbox", { name: "Name" });
  /** What a read brings that somebody else changed, once the page shows it. */
  const readAgain = async (description: string, more = {}) => {
    api.changeElsewhere(source.id, { description, ...more });
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() => expect(field(/^Description/).value).toBe(description));
  };
  await user.type(field("Name"), " ");
  await readAgain("Read again.");
  await user.type(field("Name"), "2");
  expect(field("Name").value).toBe(`${source.name} 2`);
  // A blank alone is no change: a name given elsewhere is taken, not undone by the next save.
  await user.type(field("Name"), "{Backspace}");
  expect(field("Name").value).toBe(`${source.name} `);
  await readAgain("And again.", { name: "Main warehouse" });
  expect(field("Name").value).toBe("Main warehouse");
});

describe("a change someone else saved first", () => {
  it("keeps my draft on the revision it started from, and meets the server's conflict", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    const app = openApp(`/admin/datasources/${source.id}`, api);

    const host = await screen.findByRole("textbox", { name: /Host/ });
    await user.clear(host);
    await user.type(host, "replica.internal");

    // Another administrator changes the port; the page reads the source again.
    api.changeElsewhere(source.id, {
      settings: { ...source.settings, port: 6543 },
    });
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`datasources/${source.id}$`)).length).toBeGreaterThan(1),
    );
    // My draft is unchanged, its port included.
    expect((screen.getByRole("spinbutton", { name: /Port/ }) as HTMLInputElement).value).toBe(
      "5432",
    );

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Someone else changed this data source",
    });
    // What they changed, in a few words, with their value beside the person's.
    expect(changedRows(dialog)).toEqual([{ label: "Port", yours: "5432", theirs: "6543" }]);
    expect(patches(api).at(-1)?.body).toMatchObject({ settingsVersion: 1 });
    expect(api.sources.get(source.id)?.settings).toMatchObject({ host: "db.internal", port: 6543 });

    await user.click(
      within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByRole("textbox", { name: /Host/ }) as HTMLInputElement).value).toBe(
      "replica.internal",
    );
    expect((screen.getByRole("spinbutton", { name: /Port/ }) as HTMLInputElement).value).toBe(
      "6543",
    );

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.sources.get(source.id)?.settings).toMatchObject({
        host: "replica.internal",
        port: 6543,
      }),
    );
    expect(patches(api).at(-1)?.body).toMatchObject({ settingsVersion: 2 });
  });

  it("takes theirs when asked, and follows newer reads while nothing is changed", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    const app = openApp(`/admin/datasources/${source.id}`, api);
    const name = await screen.findByRole("textbox", { name: "Name" });

    // Nothing changed here: a newer read shows.
    api.changeElsewhere(source.id, { name: "Main warehouse" });
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() => expect((name as HTMLInputElement).value).toBe("Main warehouse"));

    // Both rename it; theirs was first, so the server refuses mine, which was based on
    // the revision before theirs.
    await user.clear(name);
    await user.type(name, "Shop");
    api.changeElsewhere(source.id, { name: "Old warehouse" });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Someone else changed this data source",
    });
    expect(within(dialog).getByText("Name")).toBeTruthy();
    expect(patches(api)).toHaveLength(1);
    expect(api.sources.get(source.id)?.name).toBe("Old warehouse");
    await user.click(within(dialog).getByRole("button", { name: "Discard my changes" }));
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
        "Old warehouse",
      ),
    );
  });

  it("sends only what changed, so keeping mine on top of theirs keeps another person's change to another setting", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    openApp(`/admin/datasources/${source.id}`, api);
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Shop");
    api.changeElsewhere(source.id, { syncIntervalMinutes: 15, profiling: false });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Someone else changed this data source",
    });
    await user.click(
      within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    expect(patches(api)[1]?.body).toEqual({ name: "Shop", revision: source.revision + 1 });
    expect(api.sources.get(source.id)).toMatchObject({
      name: "Shop",
      syncIntervalMinutes: 15,
      profiling: false,
    });
  });
});

describe("connecting", () => {
  it.each([
    ["once the page they chose is shown", "shown"],
    ["before the page they chose is shown", "asked for"],
  ])("creates nothing when the person left and its test passes %s", async (_when, by) => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.test = () => ok({ version: "SQLite 3.50" });
    const held = api.wire.hold("POST", /^\/api\/v1\/datasources\/test$/);
    const app = openApp("/admin/datasources/new?engine=sqlite", api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Shop");
    await user.type(
      screen.getByRole("textbox", { name: /File on the server that runs Novi/ }),
      "/data/shop.db",
    );
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(tests(api)).toHaveLength(1));

    // Leave for the groups, and say yes to leaving.
    act(() => {
      void app.router.navigate({ to: "/admin/groups" });
    });
    const leave = await screen.findByRole("button", { name: "Leave" });
    if (by === "asked for") {
      const stop = app.router.history.subscribe(() => {
        stop();
        held.end();
      });
    }
    await user.click(leave);
    await screen.findByRole("heading", { name: "Groups", level: 1 });

    held.end();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(created(api)).toHaveLength(0);
  });

  it("saves only what its test checked: a change during the test ends that attempt", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.test = () => ok({ version: "SQLite 3.50" });
    const held = api.wire.hold("POST", /^\/api\/v1\/datasources\/test$/);
    openApp("/admin/datasources/new?engine=sqlite", api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Shop");
    const file = screen.getByRole("textbox", { name: /File on the server that runs Novi/ });
    await user.type(file, "/data/a.db");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(tests(api)).toHaveLength(1));
    expect(screen.getByText("Testing the connection…")).toBeTruthy();

    // The file changes while the test of the first one is on its way.
    await user.clear(file);
    await user.type(file, "/data/b.db");
    expect(screen.queryByText("Testing the connection…")).toBeNull();
    held.release();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(created(api)).toHaveLength(0);
    expect(screen.queryByText("SQLite 3.50")).toBeNull();

    // Connect again: the second file is tested, and that is what is saved.
    held.end();
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(created(api)).toHaveLength(1));
    expect(
      tests(api).map((call) => (call.body?.settings as { path?: string } | undefined)?.path),
    ).toEqual(["/data/a.db", "/data/b.db"]);
    expect(created(api)[0]?.body?.settings).toMatchObject({ path: "/data/b.db" });
  });
});

describe("a save on its way", () => {
  const names = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;

  /** The form of a new SQLite source named Shop, whose connecting waits for its answer. */
  async function connecting(user = userEvent.setup(), api = new FakeNovi()) {
    const held = api.wire.hold("POST", /^\/api\/v1\/datasources$/);
    const app = openApp("/admin/datasources/new?engine=sqlite", api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Shop");
    await user.type(
      screen.getByRole("textbox", { name: /File on the server that runs Novi/ }),
      "/data/shop.db",
    );
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(held.count()).toBe(1));
    return { user, api, app, held };
  }

  it.each([
    ["once the page they chose is shown", "shown"],
    ["before the page they chose is shown", "asked for"],
  ])("is asked about before the page is left, and what it made is said, %s", async (_when, by) => {
    const { user, api, app, held } = await connecting();
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    expect(leave.textContent).toContain("The save you sent may still finish.");
    if (by === "asked for") {
      const stop = app.router.history.subscribe(() => {
        stop();
        held.end();
      });
    }
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await screen.findByRole("heading", { name: "Groups", level: 1 });
    held.end();
    expect(await screen.findByText(toastSaying("Connected “Shop”"))).toBeTruthy();
    expect(created(api)).toHaveLength(1);
    expect(app.router.state.location.pathname).toBe("/admin/groups");
  });

  it.each([
    {
      how: "refused",
      answer: refuse(409, "conflict", "A data source has this name already."),
      says: "A data source has this name already.",
    },
    {
      how: "an answer that refuses nothing",
      answer: refuse(503, "unavailable", "Try again in a moment."),
      says: "Try again in a moment. It may have been saved all the same.",
    },
  ])("that failed is said where the person went: $how", async ({ answer, says }) => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.wire.interrupt("POST", /^\/api\/v1\/datasources$/, () => answer);
    const { app, held } = await connecting(user, api);
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await screen.findByRole("heading", { name: "Groups", level: 1 });
    held.end();
    expect(await screen.findByText(toastSaying("Novi could not connect “Shop”"))).toBeTruthy();
    expect(screen.getByText(says)).toBeTruthy();
    // What was typed went with the page: there is nothing to go back to.
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(app.router.state.location.pathname).toBe("/admin/groups");
  });

  it("goes to the source it made, when nothing was changed since", async () => {
    const { api, app, held } = await connecting();
    held.end();
    await waitFor(() =>
      expect(app.router.state.location.pathname).toMatch(/^\/admin\/datasources\/0/),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(created(api)).toHaveLength(1);
  });

  it("keeps what was changed since in the form, to be saved to the source it made", async () => {
    const { user, api, app, held } = await connecting();
    // Who may use it is asked once, as it is made: it is not changed on the way.
    for (const each of screen.getAllByRole("radio")) expect(each).toHaveProperty("disabled", true);
    await user.type(names(), " floor");
    held.end();
    expect(await screen.findByText(toastSaying("Connected “Shop”"))).toBeTruthy();
    expect(app.router.state.location.pathname).toBe("/admin/datasources/new");
    expect(names().value).toBe("Shop floor");

    act(() => void app.router.navigate({ to: "/admin/groups" }));
    const leave = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leave).getByRole("button", { name: "Cancel" }));

    // The page is there again once the dialog has closed, which the router says a moment later.
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(app.router.state.location.pathname).toMatch(/^\/admin\/datasources\/0/),
    );
    expect(created(api)).toHaveLength(1);
    expect(patches(api).map((call) => call.body)).toMatchObject([{ name: "Shop floor" }]);
    expect([...api.sources.values()].map((source) => source.name)).toEqual(["Shop floor"]);
  });

  it("leaves someone typing where they type as a source is made, and as it gets its page", async () => {
    const { user, app, held } = await connecting();
    const first = names();
    await user.click(first);
    await user.keyboard(" flo");
    held.end();
    expect(await screen.findByText(toastSaying("Connected “Shop”"))).toBeTruthy();
    await user.keyboard("or");
    expect(document.activeElement).toBe(first);
    expect(first.value).toBe("Shop floor");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(first.isConnected).toBe(false));
    expect(app.router.state.location.pathname).toMatch(/^\/admin\/datasources\/0/);
    expect(app.router.history.length).toBe(1);
    expect(document.activeElement).toBe(names());
    await user.keyboard(" 2");
    expect(names().value).toBe("Shop floor 2");
  });

  it("of a source there is says what is true as its answer comes", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    const app = openApp(`/admin/datasources/${source.id}`, api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " A");
    const held = api.wire.hold("PATCH", /^\/api\/v1\/datasources\//);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    await user.type(names(), "B");
    act(() => void app.router.navigate({ to: "/admin/groups" }));
    await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    held.end();
    // Saved, but for what was typed since.
    const leave = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leave).getByRole("button", { name: "Cancel" }));
    expect(names().value).toBe(`${source.name} AB`);
    expect(api.sources.get(source.id)?.name).toBe(`${source.name} A`);
  });
});

describe("another data source shown in place of one", () => {
  it("drops a sync asked for offline, and never syncs the next one for it", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const [first, second] = ["Shop", "Items"].map((name) => {
      const source = savedSource(engine("sqlite"), {
        name,
        settings: { path: `/data/${name.toLowerCase()}.db` },
      });
      api.seed(source);
      return source;
    });
    if (!first || !second) throw new Error("No data sources.");
    const syncs = () => api.callsTo("POST", /\/datasources\/[^/]+\/sync$/).map((call) => call.path);
    const app = openApp(`/admin/datasources/${second.id}`, api);
    const open = (id: string) =>
      act(() => app.router.navigate({ to: "/admin/datasources/$id", params: { id } }));
    // Read before, so going back to it shows it at once.
    await screen.findByDisplayValue("Items");
    await open(first.id);
    await screen.findByDisplayValue("Shop");

    act(() => onlineManager.setOnline(false));
    await user.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() =>
      expect(
        app.queryClient
          .getMutationCache()
          .getAll()
          .some((each) => each.state.isPaused),
      ).toBe(true),
    );
    await open(second.id);
    await screen.findByDisplayValue("Items");
    // It waits for no sync of its own.
    expect(screen.getByRole("button", { name: "Sync now" }).getAttribute("aria-busy")).not.toBe(
      "true",
    );
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
    expect(syncs()).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(syncs()).toEqual([`/api/v1/datasources/${second.id}/sync`]));
  });

  it("a dialog open for one data source does not stay to ask about the next", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const first = savedSource(engine("sqlite"), { name: "Shop", settings: { path: "/a.db" } });
    const second = savedSource(engine("sqlite"), { name: "Items", settings: { path: "/b.db" } });
    api.seed(first);
    api.seed(second);
    const app = openApp(`/admin/datasources/${second.id}`, api);
    const open = (id: string) =>
      act(() => app.router.navigate({ to: "/admin/datasources/$id", params: { id } }));
    await screen.findByDisplayValue("Items");
    await open(first.id);
    await screen.findByDisplayValue("Shop");
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove data source" }));
    await screen.findByRole("dialog", { name: "Remove “Shop”?" });
    // Back, with the dialog open: it asked about Shop, and does not come to ask about Items.
    await open(second.id);
    await screen.findByDisplayValue("Items");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("a read in the background that fails", () => {
  it("leaves the form, and what is typed in it, where they are", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    openApp(`/admin/datasources/${source.id}`, api);
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Warehouse, renamed");

    // The person starts a sync; the reads that follow it fail while the server restarts.
    const recover = api.wire.failWhile("GET", /^\/api\/v1\/datasources\/[^/]+$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await user.click(screen.getByRole("button", { name: "Sync now" }));
    expect(await screen.findByText("Novi could not read this page again.")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveProperty(
      "value",
      "Warehouse, renamed",
    );
    expect(screen.queryByText("Novi could not load this data source")).toBeNull();

    // The server is back: the line goes, and the typing is still there to save.
    recover();
    await waitFor(() =>
      expect(screen.queryByText("Novi could not read this page again.")).toBeNull(),
    );
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveProperty(
      "value",
      "Warehouse, renamed",
    );
  });
});

describe("secrets", () => {
  it("removes a stored secret the person removed, even when its control is then hidden", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      settings: {
        host: "db.internal",
        port: 5432,
        database: "shop",
        user: "reader",
        tls: "verify",
      },
      secrets: { password: { set: true }, caCertificate: { set: true } },
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    // The certificate is an advanced setting.
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    await user.click(await screen.findByRole("button", { name: "Remove CA certificate (PEM)" }));
    expect(screen.getByText("CA certificate (PEM) will be removed when you save.")).toBeTruthy();

    // Turning verification off hides the certificate; the removal still stands.
    await user.click(screen.getByRole("radio", { name: /^Encrypted, certificate not checked/ }));
    expect(screen.queryByText("CA certificate (PEM) will be removed when you save.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body?.settings).toEqual({
      host: "db.internal",
      port: 5432,
      database: "shop",
      user: "reader",
      tls: "require",
      maxConnections: 5,
      caCertificate: null,
    });
    await waitFor(() =>
      expect(api.sources.get(source.id)?.secrets.caCertificate).toEqual({ set: false }),
    );
    // The password, left alone, is kept.
    expect(api.sources.get(source.id)?.secrets.password).toEqual({ set: true });
  });
});

describe("the server's refusals", () => {
  it("land on the control they name, opening Advanced options for one of its own", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    api.wire.interrupt("PATCH", /^\/api\/v1\/datasources\//, () =>
      refuse(400, "invalid-request", "Choose one of the listed intervals.", {
        field: "syncIntervalMinutes",
      }),
    );
    openApp(`/admin/datasources/${source.id}`, api);
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.type(name, " 2");
    expect(screen.queryByRole("combobox", { name: /^Sync tables and fields/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const interval = await screen.findByRole("combobox", { name: /^Sync tables and fields/ });
    expect(interval.getAttribute("aria-invalid")).toBe("true");
    expect(
      within(interval.closest(".ui-field") as HTMLElement).getByText(
        "Choose one of the listed intervals.",
      ),
    ).toBeTruthy();
  });
});
