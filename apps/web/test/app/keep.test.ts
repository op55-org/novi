import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { refusingStorage, type TestStorage } from "../storage.ts";

/**
 * The tab's store of unsaved work says where each thing was kept, so its
 * callers never take "kept somewhere" for "kept": in storage, where a
 * reload finds it, or in memory alone. It is bounded, forgetting oldest
 * first what no page shows, and when storage refuses a write it makes room
 * and tries once more before memory alone holds it.
 */

let now = 1_000;
let storage: TestStorage;
beforeEach(() => {
  storage = refusingStorage(false);
  now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now++);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Storage refuses every write from now on. */
const refuseWrites = () => {
  storage.full = true;
};

describe("where the store kept something", () => {
  it("is storage when storage took it, and a reload finds it", () => {
    const keep = new KeptWork();
    expect(keep.put("draft.a", { limit: 10 })).toBe("storage");
    expect(keep.where("draft.a")).toBe("storage");
    const reloaded = new KeptWork();
    expect(reloaded.get("draft.a")).toEqual({ limit: 10 });
  });

  it("is memory alone when storage refuses it, and a reload does not find it", () => {
    const keep = new KeptWork();
    refuseWrites();
    expect(keep.put("draft.a", { limit: 10 })).toBe("memory");
    expect(keep.where("draft.a")).toBe("memory");
    expect(keep.get("draft.a")).toEqual({ limit: 10 });
    expect(new KeptWork().get("draft.a")).toBeUndefined();
  });

  it("is nowhere for what is not JSON", () => {
    expect(new KeptWork().put("draft.a", 10n)).toBeNull();
  });

  it("never leaves an older copy in storage for a reload to find when a newer one is in memory alone", () => {
    const keep = new KeptWork();
    keep.put("dashboard-edit.x", { name: "Before" });
    refuseWrites();
    expect(keep.put("dashboard-edit.x", { name: "After" })).toBe("memory");
    expect(keep.get("dashboard-edit.x")).toEqual({ name: "After" });
    expect(new KeptWork().get("dashboard-edit.x")).toBeUndefined();
  });

  it("is memory alone while storage does not hold whose the store is, and storage once it does", () => {
    const keep = new KeptWork();
    // Storage refuses while the person signs in: only memory knows whose the store is.
    refuseWrites();
    keep.claim("ada");
    // A reload would find a store that is nobody's and forget all of it.
    expect(keep.put("draft.a", { limit: 10 })).toBe("memory");
    expect(keep.where("draft.a")).toBe("memory");

    // Storage takes writes again: the next thing kept stores whose the store is first.
    storage.full = false;
    expect(keep.put("draft.a", { limit: 20 })).toBe("storage");
    expect(keep.where("draft.a")).toBe("storage");
    const reloaded = new KeptWork();
    reloaded.claim("ada");
    expect(reloaded.get("draft.a")).toEqual({ limit: 20 });
  });

  it("tells those who listen each time it changes", () => {
    const keep = new KeptWork();
    const heard = vi.fn();
    const stop = keep.subscribe(heard);
    keep.put("draft.a", 1);
    keep.remove("draft.a");
    stop();
    keep.put("draft.b", 2);
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe("a bounded store", () => {
  it("forgets the oldest of what no page shows, by count", () => {
    const keep = new KeptWork("novi.", { entries: 3, characters: 1_000_000 });
    for (const key of ["a", "b", "c", "d"]) keep.put(key, key);
    expect(keep.where("a")).toBeUndefined();
    expect(["b", "c", "d"].map((key) => keep.get(key))).toEqual(["b", "c", "d"]);
    // Forgotten from storage too, so a reload does not find it either.
    expect(new KeptWork().get("a")).toBeUndefined();
  });

  it("forgets the oldest of what no page shows, by size", () => {
    const keep = new KeptWork("novi.", { entries: 100, characters: 250 });
    keep.put("a", "x".repeat(100));
    keep.put("b", "x".repeat(100));
    keep.put("c", "x".repeat(100));
    expect(keep.where("a")).toBeUndefined();
    expect(keep.where("b")).toBe("storage");
    expect(keep.where("c")).toBe("storage");
  });

  it("never forgets what a page shows to make room, until the page lets it go", () => {
    const keep = new KeptWork("novi.", { entries: 2, characters: 1_000_000 });
    keep.put("shown", "mine");
    const release = keep.show("shown");
    for (const key of ["b", "c", "d"]) keep.put(key, key);
    expect(keep.get("shown")).toBe("mine");
    expect(keep.where("b")).toBeUndefined();
    release();
    keep.put("e", "e");
    expect(keep.where("shown")).toBeUndefined();
  });

  it("makes room when storage refuses a write: forgets the oldest stored, and tries once more", () => {
    const keep = new KeptWork();
    keep.put("old", "x".repeat(50));
    keep.put("newer", "y".repeat(50));
    // Full until something is forgotten.
    const write = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      if (storage.getItem("novi.old") !== null) {
        storage.refused++;
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      }
      write(key, value);
    };
    expect(keep.put("draft", "z".repeat(50))).toBe("storage");
    expect(storage.refused).toBe(1);
    expect(keep.where("old")).toBeUndefined();
    expect(keep.where("newer")).toBe("storage");
  });

  it("holds in memory alone what storage still refuses after making room", () => {
    const keep = new KeptWork();
    keep.put("old", "x");
    refuseWrites();
    expect(keep.put("draft", "z")).toBe("memory");
    // Tried twice: once, then once more after forgetting the oldest stored.
    expect(storage.refused).toBe(2);
    expect(keep.where("old")).toBeUndefined();
  });
});
