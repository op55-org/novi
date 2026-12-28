import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_FIRST_LOOKS_MS } from "../../src/features/admin/datasources/data.ts";
import { ENGINES } from "./engines.ts";
import { FakeNovi, openApp, savedSource } from "./harness.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = "2026-12-05T10:00:00.000Z";

/** The served engine list's synced kind, as the fixture has it. */
function syncedKind() {
  const kind = ENGINES.find((candidate) => candidate.synced !== undefined);
  if (!kind) throw new Error("The fixture has no synced kind.");
  return kind;
}

function copied(api: FakeNovi, overrides: Parameters<typeof savedSource>[1] = {}) {
  const source = savedSource(syncedKind(), {
    name: "Boards",
    tableCount: 11,
    copy: {
      asOf: NOW,
      bytes: 3_400_000,
      lastRun: {
        startedAt: NOW,
        endedAt: "2026-12-05T10:02:05.000Z",
        rows: 18_250,
        requests: 42,
        outcome: "published",
        note: null,
      },
      stopping: false,
      waitUntil: null,
    },
    ...overrides,
  });
  api.seed(source);
  return source;
}

describe("a data source Novi copies", () => {
  it("says how old its copy is and what its last sync did", async () => {
    const api = new FakeNovi();
    const source = copied(api);
    openApp(`/admin/datasources/${source.id}`, api);
    const header = await screen.findByRole("heading", { name: "Boards", level: 1 });
    const facts = header.closest("header") as HTMLElement;
    expect(within(facts).getByText(/^Data as of /)).toBeTruthy();
    expect(screen.getByText(/took 2.1 min · 18,250 rows · 42 requests/)).toBeTruthy();
  });

  it("writes its copy's age in the zone its results are in, as every result's is written", async () => {
    const api = new FakeNovi();
    api.reportTimeZone = "Asia/Kolkata";
    const source = copied(api);
    openApp(`/admin/datasources/${source.id}`, api);
    const header = await screen.findByRole("heading", { name: "Boards", level: 1 });
    const facts = header.closest("header") as HTMLElement;
    // 10:00 UTC is 15:30 in Kolkata, whatever zone the browser is in.
    expect(await within(facts).findByText(/^Data as of .*3:30\sPM$/)).toBeTruthy();
  });

  it("is not offered a time zone, nor a sync more often than its service allows", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const kind = syncedKind();
    api.engines = api.engines.map((each) =>
      each.id === kind.id
        ? { ...each, synced: { defaultIntervalMinutes: 360, minIntervalMinutes: 60 } }
        : each,
    );
    const source = copied(api, { syncIntervalMinutes: 360 });
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const interval = await screen.findByRole("combobox", { name: /^Sync its data/ });
    expect(screen.queryByRole("combobox", { name: /^Database time zone/ })).toBeNull();
    await user.click(interval);
    const options = await screen.findAllByRole("option");
    await waitFor(() =>
      expect(options.map((option) => option.textContent)).not.toContain("Every 15 minutes"),
    );
    expect(options.map((option) => option.textContent)).toContain("Every hour");
  });

  it("starts the copy over once, after asking, and follows the sync that makes it again", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = copied(api);
    openApp(`/admin/datasources/${source.id}`, api);
    await screen.findByRole("heading", { name: "Boards", level: 1 });
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Start the copy over" }));
    const dialog = await screen.findByRole("dialog", { name: "Start the copy of “Boards” over?" });
    // Cancelled: nothing is sent.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.callsTo("POST", /\/copy\/start-over$/)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Start the copy over" }));
    const asked = await screen.findByRole("dialog", { name: "Start the copy of “Boards” over?" });
    const confirm = within(asked).getByRole("button", { name: "Start the copy over" });
    await user.dblClick(confirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.callsTo("POST", /\/copy\/start-over$/)).toHaveLength(1);
    expect(await screen.findByText("Making the copy of “Boards” again")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Stop sync|Syncing/ })).toBeTruthy();
  });

  it("is not offered a copy to start over when it is a database", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const database = ENGINES.find((each) => each.synced === undefined);
    if (!database) throw new Error("The fixture has no database engine.");
    const source = savedSource(database, { name: "Ledger" });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    await screen.findByRole("heading", { name: "Ledger", level: 1 });
    await user.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menuitem", { name: "Remove data source" });
    expect(screen.queryByRole("menuitem", { name: "Start the copy over" })).toBeNull();
  });

  it("keeps its largest copy as typed, and refuses one it cannot take before sending it", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = copied(api, {
      copyLimitGb: 20,
      settings: { organization: "fabrikam", signIn: "pat", projects: "all" },
      secrets: { token: { set: true }, clientSecret: { set: false } },
    });
    openApp(`/admin/datasources/${source.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const limit = screen.getByRole("textbox", { name: "Largest copy (GB)" });
    expect((limit as HTMLInputElement).value).toBe("20");
    await user.clear(limit);
    await user.type(limit, "0");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByText("Enter a whole number of gigabytes from 1 to 100000."),
    ).toBeTruthy();
    expect(api.callsTo("PATCH", /^\/api\/v1\/datasources\//)).toHaveLength(0);

    await user.clear(limit);
    await user.type(limit, "50");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.sources.get(source.id)?.copyLimitGb).toBe(50));
    expect(api.callsTo("PATCH", /^\/api\/v1\/datasources\//).at(-1)?.body).toEqual({
      copyLimitGb: 50,
      revision: source.revision,
    });
  });

  it("says when the installation opens places on its own machine to synced sources", async () => {
    const api = new FakeNovi();
    api.syncLoopback = ["127.0.0.1:3241"];
    const source = copied(api);
    openApp(`/admin/datasources/${source.id}`, api);
    expect(
      await screen.findByText(
        "This installation lets synced sources reach 127.0.0.1:3241 on its own machine over plain http, for trying Novi against a stand-in.",
      ),
    ).toBeTruthy();
  });

  it("says why its last sync made the copy again", async () => {
    const api = new FakeNovi();
    const source = copied(api);
    const note = "The copy was written by an older release of Novi, so this sync made it again.";
    api.seed({
      ...source,
      copy: source.copy?.lastRun
        ? { ...source.copy, lastRun: { ...source.copy.lastRun, note } }
        : source.copy,
    });
    openApp(`/admin/datasources/${source.id}`, api);
    expect(await screen.findByText(note)).toBeTruthy();
  });
});

describe("a sync of a data source Novi copies", () => {
  // The page reads the source again every few seconds: time moves on by itself, and at a word.
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** Lets time pass, less than between two reads of a source, until the page says something. */
  async function readUntil(said: string | RegExp) {
    for (let steps = 0; steps < 400 && screen.queryByText(said) === null; steps++) {
      await act(() => vi.advanceTimersByTimeAsync((SYNC_FIRST_LOOKS_MS[0] ?? 0) / 2));
    }
    expect(screen.getByText(said)).toBeTruthy();
  }

  it("offers to stop a sync under way, once, and says plainly that it stopped", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = new FakeNovi();
    const source = copied(api, {
      sync: {
        status: "running",
        startedAt: NOW,
        lastSyncedAt: NOW,
        lastError: null,
        progress: { tables: 3, schemas: 0, through: null, stoppedBy: "time-limit", rows: 1200 },
      },
    });
    api.syncSteps = Array.from({ length: 20 }, () => "running" as const);
    openApp(`/admin/datasources/${source.id}`, api);

    const stop = await screen.findByRole("button", { name: "Stop sync" });
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
    expect(screen.getByText("1,200 rows read so far")).toBeTruthy();
    await user.click(stop);
    const stopping = await screen.findByRole("button", { name: /Stopping/ });
    await user.click(stopping);
    expect(api.callsTo("POST", /\/sync\/stop$/)).toHaveLength(1);

    // The server's next answer: stopped, as asked; not an error.
    expect(await screen.findByText("Sync stopped")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector(".ui-notice[data-tone='danger']")).toBeNull();
    expect(await screen.findByRole("button", { name: "Sync now" })).toBeTruthy();
  });

  it("says that a sync waits for a server to begin it, and follows it until it ends", async () => {
    const api = new FakeNovi();
    const stopped = {
      status: "incomplete" as const,
      startedAt: NOW,
      lastSyncedAt: NOW,
      lastError: "Stopped. Questions read the copy before until it finishes.",
      progress: { tables: 3, schemas: 0, through: null, stoppedBy: "requested" as const, rows: 40 },
      job: "queued" as const,
    };
    const source = copied(api, { sync: stopped });
    // It waits for longer than one answer: another server has the copy half made. Then a server
    // takes the job, a moment before it says so on the source.
    api.syncSteps = [stopped, stopped, { ...stopped, job: "running" }, "running", "ok"];
    openApp(`/admin/datasources/${source.id}`, api);
    expect(await screen.findByText("Waiting to sync")).toBeTruthy();
    expect(screen.queryByText("Sync stopped")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop sync" })).toBeTruthy();
    await readUntil("Syncing");
    expect(screen.queryByText("Sync stopped")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
    await readUntil(/^Synced/);
    expect(await screen.findByRole("button", { name: "Sync now" })).toBeTruthy();
  });

  it("keeps the reason of a failed sync on screen while its next attempt waits", async () => {
    const api = new FakeNovi();
    const failed = {
      status: "failed" as const,
      startedAt: NOW,
      lastSyncedAt: NOW,
      lastError: "The service refused the token.",
      progress: null,
      job: "queued" as const,
    };
    // The attempt before has failed, and its job has yet to say that another follows.
    const source = copied(api, { sync: { ...failed, job: "running" } });
    api.syncSteps = [failed, failed, "ok"];
    openApp(`/admin/datasources/${source.id}`, api);
    expect(await screen.findByText("Sync failed")).toBeTruthy();
    await readUntil(/The service refused the token\..*Another sync is waiting/);
    await readUntil(/^Synced/);
  });
});
