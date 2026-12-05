import { formSpecSchema, secretKeys } from "@novi/core";
import { describe, expect, it } from "vitest";
import { builtinDrivers, createDriverRegistry, sqliteDriver } from "../src/index.ts";

describe("the driver registry", () => {
  it("holds the built-in drivers under their ids", () => {
    const registry = createDriverRegistry(builtinDrivers());
    expect(registry.list().map((driver) => driver.id)).toEqual([
      "postgres",
      "mysql",
      "sqlite",
      "duckdb",
    ]);
    expect(registry.get("sqlite")?.displayName).toBe("SQLite");
    expect(registry.get("oracle")).toBeUndefined();
  });

  it("refuses a second driver with the same id", () => {
    const registry = createDriverRegistry([sqliteDriver()]);
    expect(() => registry.register(sqliteDriver())).toThrow(/already registered/);
  });

  it("gives each registry its own drivers", () => {
    const one = createDriverRegistry();
    const two = createDriverRegistry();
    one.register(sqliteDriver());
    expect(two.list()).toEqual([]);
  });
});

describe("the built-in drivers", () => {
  it.each(builtinDrivers().map((driver) => [driver.id, driver] as const))(
    "%s has a valid form",
    (_, driver) => {
      expect(() => formSpecSchema.parse(driver.form)).not.toThrow();
      for (const control of driver.form.sections.flatMap((section) => section.controls)) {
        expect(control.label.length).toBeGreaterThan(2);
      }
    },
  );

  it("keeps passwords and certificates in secret controls", () => {
    const registry = createDriverRegistry(builtinDrivers());
    for (const id of ["postgres", "mysql"]) {
      const form = registry.get(id)?.form;
      expect(form === undefined ? [] : secretKeys(form)).toEqual(["password", "caCertificate"]);
    }
  });

  it("names a dialect for each driver", () => {
    expect(builtinDrivers().map((driver) => driver.dialect)).toEqual([
      "postgres",
      "mysql",
      "sqlite",
      "duckdb",
    ]);
  });
});
