import type { StoredSettings } from "@novi/viz";
import { describe, expect, it } from "vitest";
import {
  isChanged,
  removeAt,
  setAt,
  storedAt,
  storedVisualization,
} from "../../src/features/visualization/index.ts";
import { putBackAt } from "../../src/features/visualization/sparse.ts";

const stored: StoredSettings = {
  markers: true,
  seriesSettings: { Books: { color: "#e0464f", title: "Reading" }, Toys: { color: "#109e7f" } },
};

describe("one value put back as it was", () => {
  const bands = (...ends: number[]) => ({ bands: ends.map((to) => ({ to })) });

  it("leaves what else changed, in the same object and the same list", () => {
    expect(putBackAt({ a: { x: 2, y: 2 }, b: 2 }, { a: { x: 1 } }, ["a", "x"])).toEqual({
      a: { x: 1, y: 2 },
      b: 2,
    });
    expect(putBackAt(bands(5, 30), bands(10, 20), ["bands", "0", "to"])).toEqual(bands(10, 30));
  });

  it("takes out what was not there, with the objects made for it and no other", () => {
    expect(putBackAt({ a: { b: { x: 1 } } }, {}, ["a", "b", "x"])).toEqual({});
    expect(putBackAt({ b: { x: 1 } }, undefined, ["b", "x"])).toBeUndefined();
    expect(putBackAt({ a: { b: { x: 1 } } }, { a: { b: {} } }, ["a", "b", "x"])).toEqual({
      a: { b: {} },
    });
  });

  it("puts back a value taken out with the objects it stood in", () => {
    expect(putBackAt({}, { a: { x: 1, y: 1 } }, ["a", "x"])).toEqual({ a: { x: 1 } });
  });

  it("leaves a list that lost or gained an entry, or is gone", () => {
    for (const now of [bands(5), bands(5, 20, 30), {}])
      expect(putBackAt(now, bands(10, 20), ["bands", "0", "to"])).toEqual(now);
  });

  it.each(["constructor", "__proto__"])("reads and writes %s as any other name", (name) => {
    const at = (value: number) => Object.fromEntries([[name, { x: value }]]);
    expect(putBackAt(at(2), at(1), [name, "x"])).toEqual(at(1));
    expect(putBackAt({ y: 1 }, {}, [name, "x"])).toEqual({ y: 1 });
  });
});

describe("stored settings stay sparse", () => {
  it("reads what is stored, and nothing where nothing is", () => {
    expect(storedAt(stored, ["markers"])).toBe(true);
    expect(storedAt(stored, ["seriesSettings", "Books", "color"])).toBe("#e0464f");
    expect(storedAt(stored, ["seriesSettings", "Garden", "color"])).toBeUndefined();
    expect(storedAt(stored, ["markers", "deeper"])).toBeUndefined();
    expect(isChanged(stored, ["seriesSettings", "Toys"])).toBe(true);
    expect(isChanged(stored, ["legend"])).toBe(false);
  });

  it("stores a value at a path, making the objects on the way and leaving the rest", () => {
    const next = setAt(stored, ["seriesSettings", "Garden", "color"], "#3060d0");
    expect(next).toEqual({
      markers: true,
      seriesSettings: {
        Books: { color: "#e0464f", title: "Reading" },
        Toys: { color: "#109e7f" },
        Garden: { color: "#3060d0" },
      },
    });
    expect(setAt({}, ["goal"], 100)).toEqual({ goal: 100 });
    // The settings given are not changed: a page can compare old and new.
    expect(stored.seriesSettings).toEqual({
      Books: { color: "#e0464f", title: "Reading" },
      Toys: { color: "#109e7f" },
    });
  });

  it("removes a value, and the objects it leaves empty, so nothing empty is stored", () => {
    expect(removeAt(stored, ["seriesSettings", "Books", "color"])).toEqual({
      markers: true,
      seriesSettings: { Books: { title: "Reading" }, Toys: { color: "#109e7f" } },
    });
    const withoutToys = removeAt(stored, ["seriesSettings", "Toys", "color"]);
    expect(withoutToys).toEqual({
      markers: true,
      seriesSettings: { Books: { color: "#e0464f", title: "Reading" } },
    });
    const bare = removeAt(removeAt(withoutToys, ["seriesSettings", "Books"]), ["markers"]);
    expect(bare).toEqual({});
  });

  it("gives the same settings back where there is nothing to remove", () => {
    expect(removeAt(stored, ["legend"])).toBe(stored);
    expect(removeAt(stored, ["seriesSettings", "Garden", "color"])).toBe(stored);
    expect(removeAt(stored, ["markers", "deeper"])).toBe(stored);
  });
});

describe("settings of a series or a column with a name every object answers to", () => {
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])(
    "%s has only what was stored for it",
    (name) => {
      const path = ["seriesSettings", name, "color"];
      expect(storedAt({ seriesSettings: {} }, ["seriesSettings", name])).toBeUndefined();
      expect(isChanged(stored, ["seriesSettings", name])).toBe(false);
      expect(removeAt(stored, ["seriesSettings", name])).toBe(stored);
      expect(removeAt(stored, path)).toBe(stored);
      const next = setAt(stored, path, "#3060d0");
      expect(storedAt(next, path)).toBe("#3060d0");
      expect(Object.keys(next.seriesSettings as object)).toEqual(["Books", "Toys", name]);
      expect(JSON.parse(JSON.stringify(next))).toEqual(next);
      expect(removeAt(next, path)).toEqual(stored);
    },
  );
});

describe("a visualization as it is stored", () => {
  it("keeps the version of its settings, and leaves out 1", () => {
    expect(storedVisualization("bar", { sort: "desc" }, undefined)).toEqual({
      type: "bar",
      settings: { sort: "desc" },
    });
    expect(storedVisualization("bar", {}, 1)).toEqual({ type: "bar", settings: {} });
    expect(storedVisualization("bar", {}, 3)).toEqual({ type: "bar", settings: {}, version: 3 });
  });
});
