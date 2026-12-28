import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_PASS_POLL_MS } from "../../src/features/admin/datasources/data.ts";
import { engine } from "./engines.ts";
import { FakeNovi, openApp, savedSource } from "./harness.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = "2026-12-05T10:00:00.000Z";

describe("a sync the server will continue", () => {
  // The page reads the source again every few seconds: time moves on by itself, and at a word.
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** Lets the longest time between two reads of a source pass. */
  const nextRead = () => act(() => vi.advanceTimersByTimeAsync(SYNC_PASS_POLL_MS + 100));

  it("is followed until it ends, saying how far it has got", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      tableCount: 1200,
      sync: {
        status: "incomplete",
        startedAt: NOW,
        lastSyncedAt: null,
        lastError: "This data source has more tables than Novi reads in one pass.",
        progress: {
          tables: 1200,
          schemas: 2,
          through: { schema: "sales", name: "orders_2019" },
          stoppedBy: "time-limit",
        },
      },
    });
    api.seed(source);
    api.syncSteps = [
      {
        status: "running",
        startedAt: NOW,
        lastSyncedAt: null,
        lastError: null,
        progress: {
          tables: 2400,
          schemas: 3,
          through: { schema: "sales", name: "returns" },
          stoppedBy: "time-limit",
        },
      },
      "ok",
    ];
    openApp(`/admin/datasources/${source.id}`, api);

    const header = await screen.findByRole("heading", { name: "Warehouse", level: 1 });
    // Each answer after the first waits for a word, so that no state passes unseen.
    const reads = api.wire.hold("GET", new RegExp(`datasources/${source.id}$`));
    const answered = async () => {
      await nextRead();
      await waitFor(() => expect(reads.count()).toBe(1));
      reads.release();
    };
    const facts = header.closest("header") ?? document.body;
    expect(await within(facts as HTMLElement).findByText("Syncing")).toBeTruthy();
    expect(
      within(facts as HTMLElement).getByText("1,200 tables and 2 schemas read so far"),
    ).toBeTruthy();
    await answered();
    expect(
      await within(facts as HTMLElement).findByText("2,400 tables and 3 schemas read so far"),
    ).toBeTruthy();
    await answered();
    expect(await screen.findByText(/^Synced/)).toBeTruthy();
    expect(screen.queryByText("Sync incomplete")).toBeNull();
  });

  it("says why one that will not continue stopped, and what to do", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      sync: {
        status: "incomplete",
        startedAt: NOW,
        lastSyncedAt: NOW,
        lastError:
          "The database closed the connection. The tables it had not read yet are kept as they were.",
        progress: { tables: 40, schemas: 0, through: null, stoppedBy: "error" },
      },
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    expect(await screen.findByText("Sync stopped")).toBeTruthy();
    expect(screen.getByText(/The database closed the connection\./)).toBeTruthy();
    expect(screen.getByText(/test the connection, then sync again/)).toBeTruthy();
    const reads = api.callsTo("GET", new RegExp(`datasources/${source.id}$`)).length;
    await nextRead();
    expect(api.callsTo("GET", new RegExp(`datasources/${source.id}$`)).length).toBe(reads);
  });
});

describe("a sync that could not read some tables", () => {
  const said =
    '1 table could not be read. What Novi had of it is kept as it was, and the next sync tries it again. "lake.events": <b>No such file</b>';

  it("is a sync that finished, and names them", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      sync: { status: "ok", startedAt: NOW, lastSyncedAt: NOW, lastError: said, progress: null },
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    const title = await screen.findByText("Some of this data source could not be read");
    // The engine's words are text, whatever they hold.
    expect(title.closest('[role="status"]')?.textContent).toContain(said);
    expect(screen.getByText(/^Synced/)).toBeTruthy();
    expect(screen.queryByText(/test the connection, then sync again/)).toBeNull();
  });

  it("says nothing where every table was read", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      sync: { status: "ok", startedAt: NOW, lastSyncedAt: NOW, lastError: null, progress: null },
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    expect(await screen.findByText(/^Synced/)).toBeTruthy();
    expect(screen.queryByText("Some of this data source could not be read")).toBeNull();
  });
});

describe("the schemas a source syncs", () => {
  it("are all of them unless some are chosen, under Advanced options, and say so where tables are counted", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), {
      tableCount: 12,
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

    await screen.findByRole("heading", { name: "Warehouse", level: 1 });
    expect(screen.queryByRole("combobox", { name: "Schemas" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    const schemas = screen.getByRole("combobox", { name: "Schemas" });
    expect(schemas.textContent).toBe("All schemas");
    await user.click(screen.getByRole("button", { name: "Replace Password" }));
    await user.click(schemas);
    await screen.findByText("Type a name");
    expect(api.callsTo("POST", /forms\/choices/)).toHaveLength(0);
    await user.keyboard("{Escape}");
    await user.click(screen.getByText("Keep the saved value"));
    api.choices = ["sales", "ops"];
    await user.click(schemas);
    await user.click(await screen.findByRole("option", { name: "sales" }));
    expect(api.callsTo("POST", /forms\/choices/)[0]?.body).toMatchObject({
      owner: { saved: { id: source.id, revision: source.settingsVersion } },
      settings: source.settings,
    });
    await user.click(schemas);
    await user.keyboard("finance{Enter}");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.sources.get(source.id)?.schemas).toEqual(["sales", "finance"]));
    expect(api.callsTo("PATCH", /datasources\//).at(-1)?.body).toEqual({
      schemas: ["sales", "finance"],
      revision: source.revision,
    });
    expect(await screen.findByText(/from 2 chosen schemas/)).toBeTruthy();
  });

  it("keep their names exactly, and are not sent when they were not changed", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    // Names a database allows: blanks at the ends, and a comma.
    const source = savedSource(engine("postgres"), {
      settings: {
        host: "db.internal",
        port: 5432,
        database: "shop",
        user: "reader",
        tls: "require",
      },
      secrets: { password: { set: true }, caCertificate: { set: false } },
      schemas: [" finance ", "sales,west"],
    });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const list = screen.getByRole("list", { name: "Schemas Novi reads" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["\u2423finance\u2423", "sales,west"]);

    // Another property changes: the schemas are not touched, and not sent.
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Ledger");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PATCH", /^\/api\/v1\/datasources\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /^\/api\/v1\/datasources\//)[0]?.body).toEqual({
      name: "Ledger",
      revision: source.revision,
    });
    expect(api.sources.get(source.id)?.schemas).toEqual([" finance ", "sales,west"]);

    // One more is added: the others go back as they were.
    await user.click(screen.getByRole("combobox", { name: "Schemas" }));
    await user.keyboard(" ops {Enter}");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.sources.get(source.id)?.schemas).toEqual([" finance ", "sales,west", " ops "]),
    );
  });

  it("are not offered for an engine without schemas", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { settings: { path: "/data/shop.db" } });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    expect(screen.queryByRole("textbox", { name: "Schemas" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Schemas" })).toBeNull();
  });

  it.each(["postgres", "duckdb"])(
    "reads exact names on separate lines for %s and ignores repeats",
    async (id) => {
      const user = userEvent.setup();
      const api = new FakeNovi();
      const source = savedSource(engine(id), {
        settings:
          id === "postgres"
            ? { host: "db.internal", database: "shop", user: "reader", tls: "require" }
            : { path: "/data/shop.duckdb" },
        schemas: ["Hotel"],
      });
      api.choices = ["Hotel", "HotelAudits"];
      api.seed(source);
      openApp(`/admin/datasources/${source.id}`, api);
      await user.click(await screen.findByRole("button", { name: "Advanced options" }));
      if (id === "postgres") {
        const picker = screen.getByRole("combobox", { name: "Schemas" });
        await user.click(picker);
        await user.keyboard("Hotel");
        await screen.findByRole("option", { name: "HotelAudits" });
        await user.keyboard("{Enter}");
        expect(screen.queryByRole("button", { name: "Remove HotelAudits" })).toBeNull();
        await user.click(picker);
      } else {
        await user.click(screen.getByRole("textbox", { name: "Schemas" }));
      }
      await user.paste(" sales,west \nHotel\r\n:ops\n:ops");
      await user.keyboard("{Enter}");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() =>
        expect(api.sources.get(source.id)?.schemas).toEqual(["Hotel", " sales,west ", ":ops"]),
      );
    },
  );
});
