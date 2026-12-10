import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("offers to stop a sync under way, once, and says plainly that it stopped", async () => {
    const user = userEvent.setup();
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
    api.syncSteps = ["running", "running", "running"];
    openApp(`/admin/datasources/${source.id}`, api);

    const stop = await screen.findByRole("button", { name: "Stop sync" });
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
    expect(screen.getByText("1,200 rows read so far")).toBeTruthy();
    await user.click(stop);
    const stopping = await screen.findByRole("button", { name: /Stopping/ });
    await user.click(stopping);
    expect(api.callsTo("POST", /\/sync\/stop$/)).toHaveLength(1);

    // The server's next answer: stopped, as asked; not an error.
    expect(await screen.findByText("Sync stopped", {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector(".ui-notice[data-tone='danger']")).toBeNull();
    expect(await screen.findByRole("button", { name: "Sync now" })).toBeTruthy();
  }, 20_000);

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
});
