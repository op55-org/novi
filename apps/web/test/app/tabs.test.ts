import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserTabs, type TabMessage } from "../../src/app/tabs.ts";

describe("tabs of one browser", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hear each other on the browser's channel, and never themselves", async () => {
    const one = browserTabs();
    const two = browserTabs();
    const heardByOne: TabMessage[] = [];
    const heardByTwo: TabMessage[] = [];
    one.listen((message) => heardByOne.push(message));
    two.listen((message) => heardByTwo.push(message));
    one.post({ kind: "signed-in", person: "p1" });
    await waitFor(() => expect(heardByTwo).toEqual([{ kind: "signed-in", person: "p1" }]));
    expect(heardByOne).toEqual([]);
    one.close();
    two.close();
  });

  it("use a storage key where the browser has no channel, and ignore what is not a message", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const tab = browserTabs();
    const heard: TabMessage[] = [];
    tab.listen((message) => heard.push(message));
    const written: string[] = [];
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
      if (key === "novi.session") written.push(value);
    });
    tab.post({ kind: "signed-out" });
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? "")).toMatchObject({ kind: "signed-out" });
    setItem.mockRestore();

    // Another tab's write arrives as a storage event.
    const event = (newValue: string | null) =>
      window.dispatchEvent(new StorageEvent("storage", { key: "novi.session", newValue }));
    event(JSON.stringify({ kind: "signed-in", person: "p2", at: 1 }));
    event(JSON.stringify({ kind: "signed-in" }));
    event("not json");
    event(null);
    expect(heard).toEqual([{ kind: "signed-in", person: "p2" }]);
    tab.close();
    event(JSON.stringify({ kind: "signed-out" }));
    expect(heard).toHaveLength(1);
  });
});
