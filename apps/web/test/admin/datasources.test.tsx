import { DEFAULT_CACHE_TTL_SECONDS } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SYNC_FIRST_LOOKS_MS, SYNC_POLL_MS } from "../../src/features/admin/datasources/data.ts";
import { ENGINES, engine } from "./engines.ts";
import { FakeNovi, ok, openApp, refuse, savedSource } from "./harness.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const sent = (api: FakeNovi, method: string, path: RegExp) =>
  api.callsTo(method, path).at(-1)?.body;

describe("adding a data source from nothing", () => {
  it("chooses an engine, fails a test, corrects it, and connects", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.syncSteps = ["running", "ok"];
    api.test = (body) => {
      const files = (body.settings as { dataFiles?: string }).dataFiles ?? "";
      return files.includes("order.csv")
        ? refuse(
            502,
            "datasource-unavailable",
            'There is no file at "/data/order.csv". Check the path.',
          )
        : ok({ version: "DuckDB v2.0.1" });
    };
    openApp("/admin/datasources", api);

    // An empty installation says so in a line, and offers to add one.
    expect(await screen.findByRole("heading", { name: "No data sources yet" })).toBeTruthy();
    await user.click(screen.getByRole("link", { name: "Add a data source" }));

    // The engines the server offers, in its order, each with its name.
    const kinds = await screen.findByRole("list", { name: "Kinds of database" });
    expect(
      within(kinds)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(
      ENGINES.filter((each) => !each.synced?.managedFiles).map((each) =>
        expect.stringContaining(each.displayName),
      ),
    );
    await user.click(within(kinds).getByRole("link", { name: /^DuckDB/ }));

    // Connecting with nothing typed marks the name, and takes the person to it.
    await user.click(await screen.findByRole("button", { name: "Connect" }));
    const name = screen.getByRole("textbox", { name: "Name" });
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Give the data source a name.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(name));

    // A failed test: the server's message in place, and the offer to connect anyway.
    await user.type(name, "Shop");
    await user.type(screen.getByRole("textbox", { name: /Data files/ }), "/data/order.csv");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    const failure = await screen.findByRole("alert");
    expect(failure.textContent).toContain('There is no file at "/data/order.csv". Check the path.');
    expect(within(failure).getByRole("button", { name: "Connect anyway" })).toBeTruthy();
    expect(api.callsTo("POST", /^\/api\/v1\/datasources$/)).toHaveLength(0);

    // A corrected one, tried first, then connected.
    const files = screen.getByRole("textbox", { name: /Data files/ });
    await user.clear(files);
    await user.type(files, "/data/orders.csv");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("DuckDB v2.0.1")).toBeTruthy();
    const reads = api.wire.hold("GET", /\/datasources\/[^/]+$/);
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(api.callsTo("POST", /^\/api\/v1\/datasources$/)).toHaveLength(1));
    expect(sent(api, "POST", /^\/api\/v1\/datasources$/)).toEqual({
      name: "Shop",
      description: null,
      engine: "duckdb",
      // Defaults are sent; the disk limit waits for spilling to be turned on, so it is not.
      settings: {
        dataFiles: "/data/orders.csv",
        maxConnections: 2,
        memoryLimitMb: 2048,
        spill: false,
      },
      timeZone: null,
      syncIntervalMinutes: 60,
      cacheTtlSeconds: DEFAULT_CACHE_TTL_SECONDS,
      profiling: true,
      access: "none",
    });

    // The new source's page follows its sync until it ends.
    await waitFor(() => expect(reads.count()).toBe(1));
    reads.release();
    expect(await screen.findByRole("heading", { name: "Shop", level: 1 })).toBeTruthy();
    expect(await screen.findByText("Waiting for its first sync")).toBeTruthy();
    await waitFor(() => expect(reads.count()).toBe(1));
    reads.release();
    expect(await screen.findByText("Syncing")).toBeTruthy();
    reads.end();
    expect(await screen.findByText(/^Synced/)).toBeTruthy();
    expect(screen.getByText("2 tables")).toBeTruthy();
  });

  it("says beside its name, once, which engine has not met the real thing yet, as each declares", async () => {
    const user = userEvent.setup();
    openApp("/admin/datasources/new", new FakeNovi());
    const kinds = await screen.findByRole("list", { name: "Kinds of database" });
    const marked = within(kinds)
      .getAllByRole("link")
      .filter((link) => within(link).queryByText("Experimental") !== null)
      .map((link) => ENGINES.find((each) => link.textContent?.startsWith(each.displayName))?.id);
    const declared = ENGINES.filter((each) => each.experimental).map((each) => each.id);
    expect(declared.length).toBeGreaterThan(0);
    expect(marked).toEqual(declared);
    // Its name says nothing of it, nor does a form's of one that has.
    expect(ENGINES.filter((each) => /experimental/i.test(each.displayName))).toEqual([]);

    await user.click(
      within(kinds)
        .getAllByRole("link")
        .find((link) => within(link).queryByText("Experimental") !== null) as HTMLElement,
    );
    const title = await screen.findByRole("heading", { level: 1, name: /New data source/ });
    expect(within(title).getByText("Experimental")).toBeTruthy();
    expect(screen.getAllByText("Experimental")).toHaveLength(1);
  });

  it("shows no status on the form of an engine that has met the real thing", async () => {
    openApp("/admin/datasources/new?engine=postgres", new FakeNovi());
    await screen.findByRole("heading", { level: 1, name: "New data source: PostgreSQL" });
    expect(screen.queryByText("Experimental")).toBeNull();
  });

  it("shows the trail back to its area above a page inside one, and none above the area", async () => {
    const user = userEvent.setup();
    openApp("/admin/datasources/new", new FakeNovi());
    const trail = await screen.findByRole("navigation", { name: "Breadcrumbs" });
    await user.click(within(trail).getByRole("link", { name: "Data sources" }));
    await screen.findByRole("heading", { level: 1, name: "Data sources" });
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
  });

  it("shows an error the server ties to a setting beside it, and offers no way around it", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.test = () =>
      refuse(400, "invalid-request", "Novi may not open files in that folder.", { field: "path" });
    openApp("/admin/datasources/new?engine=sqlite", api);

    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Shop");
    await user.type(
      screen.getByRole("textbox", { name: /File on the server that runs Novi/ }),
      "/etc/shop.db",
    );
    await user.click(screen.getByRole("button", { name: "Connect" }));

    const path = screen.getByRole("textbox", { name: /File on the server that runs Novi/ });
    await waitFor(() => expect(path.getAttribute("aria-invalid")).toBe("true"));
    const message = document.getElementById(path.getAttribute("aria-errormessage") ?? "");
    expect(message?.textContent).toBe("Novi may not open files in that folder.");
    expect(screen.queryByRole("button", { name: "Connect anyway" })).toBeNull();
    // Changing the setting clears what the server said about it.
    await user.type(path, "x");
    expect(path.getAttribute("aria-invalid")).toBeNull();
  });

  it("asks who may use it, administrators only unless chosen, and samples unless told not to", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    openApp("/admin/datasources/new?engine=sqlite", api);
    const group = await screen.findByRole("group", { name: "Who may use it" });
    const choices = within(group).getAllByRole("radio");
    expect(choices.map((choice) => (choice as HTMLInputElement).checked)).toEqual([
      false,
      false,
      true,
    ]);
    await user.click(
      within(group).getByRole("radio", { name: /Everyone can see saved questions/ }),
    );
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Shop");
    await user.type(
      screen.getByRole("textbox", { name: /File on the server that runs Novi/ }),
      "/data/shop.db",
    );
    // Sampling is one of the options most people never change.
    expect(screen.queryByRole("switch", { name: /Sample tables/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    await user.click(screen.getByRole("switch", { name: /Sample tables/ }));
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/v1\/datasources$/)).toHaveLength(1));
    expect(sent(api, "POST", /^\/api\/v1\/datasources$/)).toMatchObject({
      access: "view",
      profiling: false,
    });
  });

  it("does not sample an engine that bills by the data read unless told to", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const sqlite = engine("sqlite");
    api.engines = api.engines.map((each) =>
      each.id === "sqlite"
        ? { ...sqlite, capabilities: { ...sqlite.capabilities, billsByRead: true } }
        : each,
    );
    openApp("/admin/datasources/new?engine=sqlite", api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Warehouse");
    await user.type(
      screen.getByRole("textbox", { name: /File on the server that runs Novi/ }),
      "/data/shop.db",
    );
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    const sample = screen.getByRole("switch", { name: /Sample tables/ }) as HTMLInputElement;
    expect(sample.checked).toBe(false);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/v1\/datasources$/)).toHaveLength(1));
    expect(sent(api, "POST", /^\/api\/v1\/datasources$/)).toMatchObject({ profiling: false });
  });

  it("says a file is on the server that runs Novi, and which folders it may be in", async () => {
    const api = new FakeNovi();
    openApp("/admin/datasources/new?engine=sqlite", api);
    const path = await screen.findByRole("textbox", { name: /File on the server that runs Novi/ });
    // No invented example: the folders the server may open files from, as its operator set them.
    expect(path.getAttribute("placeholder")).toBeNull();
    const help = document.getElementById(
      (path.getAttribute("aria-describedby") ?? "").split(" ")[0] ?? "",
    );
    expect(help?.textContent).toContain(
      "Folders Novi may open files from: /data/files, /mnt/shared",
    );
  });

  it("keeps toasts off the row of buttons that ends the form, Connect among them", async () => {
    const api = new FakeNovi();
    openApp("/admin/datasources/new?engine=sqlite", api);
    const connect = await screen.findByRole("button", { name: "Connect" });
    // Toasts rise above what is marked so (ui/Toast.tsx): here the whole row, not only Connect.
    const row = connect.closest("[data-toast-clear]");
    expect(row).not.toBeNull();
    expect(row?.contains(screen.getByRole("button", { name: "Test connection" }))).toBe(true);
  });

  it("asks for an account that can only read only where the engine cannot be held to reading", async () => {
    // PostgreSQL runs each query in a read-only transaction: no words needed.
    openApp("/admin/datasources/new?engine=postgres", new FakeNovi());
    expect(await screen.findByRole("textbox", { name: /Host/ })).toBeTruthy();
    expect(screen.queryByText("Give Novi an account that can only read.")).toBeNull();
  });
});

describe("one data source", () => {
  it("never shows a stored password, tests with it, and saves only what changed", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const postgres = engine("postgres");
    const source = savedSource(postgres, {
      settings: {
        host: "db.internal",
        port: 5432,
        database: "shop",
        user: "reader",
        tls: "require",
      },
      secrets: { password: { set: true }, caCertificate: { set: false } },
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);

    expect(await screen.findByText("Saved. It is not shown.")).toBeTruthy();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    const save = screen.getByRole("button", { name: "Save changes" });
    expect((save as HTMLButtonElement).disabled).toBe(true);

    // A new name alone needs no test and sends no settings.
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Main warehouse");
    await user.click(save);
    await waitFor(() => expect(api.callsTo("PATCH", /datasources\//)).toHaveLength(1));
    expect(api.callsTo("POST", /test$/)).toHaveLength(0);
    expect(sent(api, "PATCH", /datasources\//)).not.toHaveProperty("settings");

    // A new host is tested with the saved password, then saved without it.
    const host = screen.getByRole("textbox", { name: /Host/ });
    await user.clear(host);
    await user.type(host, "replica.internal");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PATCH", /datasources\//)).toHaveLength(2));
    const tested = sent(api, "POST", /test$/);
    expect(tested).toMatchObject({ engine: "postgres", datasourceId: source.id });
    expect(tested?.settings).not.toHaveProperty("password");
    expect(sent(api, "PATCH", /datasources\//)?.settings).toEqual({
      host: "replica.internal",
      port: 5432,
      database: "shop",
      user: "reader",
      tls: "require",
      maxConnections: 5,
    });
  });

  it.each([
    { held: null, shown: "Not set", chosen: "UTC", option: "UTC", saved: "UTC" },
    { held: "UTC", shown: "UTC", chosen: "Not set", option: /^Not set/, saved: null },
  ])("tells no time zone from UTC: $shown, and $chosen when it is chosen", async (zones) => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      settings: {
        host: "db.internal",
        port: 5432,
        database: "shop",
        user: "reader",
        tls: "require",
      },
      secrets: { password: { set: true }, caCertificate: { set: false } },
      timeZone: zones.held,
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const zone = screen.getByRole("combobox", { name: "Database time zone" });
    expect(zone.textContent).toBe(zones.shown);
    await user.click(zone);
    expect((await screen.findByRole("option", { name: /^Not set/ })).textContent).toBe(
      "Not setTimes without a zone are read as UTC, and reports use the site's time zone.",
    );
    await user.click(screen.getByRole("option", { name: zones.option }));
    expect(zone.textContent).toBe(zones.chosen);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.sources.get(source.id)?.timeZone).toBe(zones.saved));
  });

  it("offers a question about it first once its tables are read, and describing them second", async () => {
    const api = new FakeNovi();
    const at = "2026-12-05T10:00:00.000Z";
    const waiting = savedSource(engine("sqlite"), {
      name: "Shop",
      settings: { path: "/data/files/shop.db" },
      sync: {
        status: "pending",
        startedAt: null,
        lastSyncedAt: null,
        lastError: null,
        progress: null,
      },
    });
    api.seed(waiting);
    const { queryClient } = openApp(`/admin/datasources/${waiting.id}`, api);
    await screen.findByRole("heading", { name: "Shop" });
    // Its tables are not read yet: nothing to ask about.
    expect(screen.queryByRole("link", { name: "Ask a question" })).toBeNull();

    api.sources.set(waiting.id, {
      ...waiting,
      tableCount: 3,
      sync: { status: "ok", startedAt: at, lastSyncedAt: at, lastError: null, progress: null },
    });
    await act(() => queryClient.invalidateQueries());
    const ask = await screen.findByRole("link", { name: "Ask a question" });
    const describe = screen.getByRole("link", { name: "Describe its tables" });
    expect(ask.compareDocumentPosition(describe) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ask.getAttribute("href")).toBe(`/browse#browse-${waiting.id}`);
  });

  it("syncs now and follows the sync until it ends", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { settings: { path: "/data/shop.db" } });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    const press = await screen.findByRole("button", { name: "Sync now" });
    // Each answer waits for a word, so that no state passes unseen.
    const reads = api.wire.hold("GET", new RegExp(`datasources/${source.id}$`));
    const nextRead = async () => {
      await waitFor(() => expect(reads.count()).toBe(1));
      reads.release();
    };
    await user.click(press);
    for (const said of ["Waiting to sync", "Syncing", /^Synced/]) {
      await nextRead();
      expect(await screen.findByText(said)).toBeTruthy();
    }
  });

  it("asks about a sync sooner at first, and then no more often than every two seconds", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const api = new FakeNovi();
    const { sync, ...rest } = savedSource(engine("sqlite"));
    const source = {
      ...rest,
      sync: { ...sync, status: "running" as const, job: "running" as const },
    };
    api.seed(source);
    api.syncSteps = Array.from({ length: 50 }, () => "running" as const);
    openApp(`/admin/datasources/${source.id}`, api);
    const reads = () => api.callsTo("GET", new RegExp(`datasources/${source.id}$`)).length;
    while (reads() === 0) await act(() => vi.advanceTimersByTimeAsync(10));
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    await pass(200);
    expect(reads()).toBe(2);
    const quick = SYNC_FIRST_LOOKS_MS.length;
    await pass(SYNC_FIRST_LOOKS_MS.reduce((all, each) => all + each, 0));
    expect(reads()).toBe(1 + quick);
    await pass(5 * SYNC_POLL_MS);
    expect(reads()).toBeLessThanOrEqual(1 + quick + 5);
  });

  it("does not go on asking sooner while the server fails to answer", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const api = new FakeNovi();
    const { sync, ...rest } = savedSource(engine("sqlite"));
    api.seed({ ...rest, sync: { ...sync, status: "running", job: "running" } });
    openApp("/admin/datasources", api);
    const reads = () => api.callsTo("GET", /\/datasources$/).length;
    while (reads() === 0) await act(() => vi.advanceTimersByTimeAsync(10));
    api.wire.failWhile("GET", /\/datasources$/, () => refuse(503, "unavailable", "Restarting."));
    const quick = SYNC_FIRST_LOOKS_MS.length;
    for (let at = 0; at < 10 * SYNC_POLL_MS; at += 50)
      await act(() => vi.advanceTimersByTimeAsync(50));
    expect(reads()).toBeGreaterThan(1);
    expect(reads()).toBeLessThanOrEqual(1 + quick + 10);
  });

  it("says what a failed sync said, and what to do", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), {
      sync: {
        status: "failed",
        startedAt: "2026-12-05T09:00:00.000Z",
        lastSyncedAt: null,
        lastError: "Novi could not open /data/shop.db: the file is not there.",
        progress: null,
      },
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    expect(await screen.findByText("Sync failed")).toBeTruthy();
    expect(
      screen.getByText(/Novi could not open \/data\/shop.db: the file is not there\./),
    ).toBeTruthy();
    expect(screen.getByText(/test the connection, then sync again/)).toBeTruthy();
  });

  it("is removed only once its name is typed, after saying what stops working", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { name: "Shop" });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove data source" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove “Shop”?" });
    expect(dialog.textContent).toContain("Questions built on it stop working");
    const confirm = within(dialog).getByRole("button", { name: "Remove data source" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(within(dialog).getByRole("textbox"), "Sho");
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(within(dialog).getByRole("textbox"), "p");
    await user.click(confirm);
    await waitFor(() => expect(api.callsTo("DELETE", /datasources\//)).toHaveLength(1));
    expect(await screen.findByRole("heading", { name: "Data sources", level: 1 })).toBeTruthy();
  });

  it("is not read while it is being removed, and followed again where that fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = new FakeNovi();
    const { sync, ...rest } = savedSource(engine("sqlite"), { name: "Shop" });
    const source = {
      ...rest,
      sync: { ...sync, status: "running" as const, job: "running" as const },
    };
    api.seed(source);
    api.syncSteps = Array.from({ length: 50 }, () => "running" as const);
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove data source" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove “Shop”?" });
    await user.type(within(dialog).getByRole("textbox"), "Shop");
    const removal = api.wire.hold("DELETE", /datasources\//);
    api.wire.interrupt("DELETE", /datasources\//, () => refuse(503, "unavailable", "Restarting."));
    await user.click(within(dialog).getByRole("button", { name: "Remove data source" }));
    await waitFor(() => expect(removal.count()).toBe(1));
    const reads = () => api.callsTo("GET", new RegExp(`datasources/${source.id}$`)).length;
    const before = reads();
    await act(() => vi.advanceTimersByTimeAsync(5 * SYNC_POLL_MS));
    expect(reads()).toBe(before);
    removal.end();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it("refuses someone who is not an administrator, and says who can help", async () => {
    const api = new FakeNovi();
    api.isAdmin = false;
    openApp("/admin/datasources", api);
    expect(
      await screen.findByRole("heading", { name: "You don't have access to administration" }),
    ).toBeTruthy();
  });

  it("offers Retry when the list cannot be loaded", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    let failing = true;
    const answer = api.fetch.getMockImplementation();
    api.fetch.mockImplementation(async (input, init) => {
      if (failing && String(input).endsWith("/api/v1/datasources")) throw new TypeError("offline");
      return answer ? answer(input, init) : new Response(null, { status: 500 });
    });
    openApp("/admin/datasources", api);
    expect(
      await screen.findByRole("heading", { name: "Novi could not load the data sources" }),
    ).toBeTruthy();
    failing = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "No data sources yet" })).toBeTruthy();
  });
});
