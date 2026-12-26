import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READING_POLL_MS } from "../../src/features/questions/metadata.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { customers, datasource, orders } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion } from "./harness.tsx";

/**
 * A list of data open while a source's tables are still being read shows
 * them when they arrive, without being opened again.
 */

// The list asks again every few seconds: time moves on by itself, and at a word.
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a list of data open while a source's tables are being read", () => {
  useBoxes(1200, 800);

  it("shows its tables when they arrive", async () => {
    const api = new FakeQuestionApi();
    api.tables = [];
    api.datasource = {
      ...datasource,
      sync: {
        status: "running",
        startedAt: null,
        lastSyncedAt: null,
        lastError: null,
        progress: null,
      },
    };
    openQuestion(api, "/question/new");
    await screen.findByRole("heading", { name: "New question" });
    // Read while the sync runs: no tables yet.
    expect(await screen.findByText("No data to ask about yet")).toBeDefined();
    expect(screen.queryByRole("option", { name: /Orders/ })).toBeNull();

    // The sync reads its tables.
    const at = new Date().toISOString();
    api.tables = [orders, customers];
    api.datasource = {
      ...datasource,
      sync: { status: "ok", startedAt: at, lastSyncedAt: at, lastError: null, progress: null },
    };
    await act(() => vi.advanceTimersByTimeAsync(READING_POLL_MS + 100));
    await waitFor(() => {
      const list = screen.getByRole("listbox", { name: "Data" });
      expect(within(list).getByRole("option", { name: /Orders/ })).toBeDefined();
    });
  });
});
