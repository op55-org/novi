import { describe, expect, it } from "vitest";
import type { RouteContract, TableWithFields } from "../src/index.ts";
import * as core from "../src/index.ts";

/** Every route contract `core` exports, from the `*Routes` objects. */
function contracts(): [string, RouteContract][] {
  const out: [string, RouteContract][] = [];
  for (const [name, value] of Object.entries(core)) {
    if (!name.endsWith("Routes") || typeof value !== "object" || value === null) continue;
    for (const [key, route] of Object.entries(value))
      out.push([`${name}.${key}`, route as RouteContract]);
  }
  return out;
}

describe("route contracts", () => {
  const all = contracts();

  it("are many, each under /api/v1/ with a summary", () => {
    expect(all.length).toBeGreaterThan(60);
    for (const [name, route] of all) {
      expect(route.path, name).toMatch(/^\/api\/v1\//);
      expect(route.summary, name).toBeTruthy();
    }
  });

  it("never repeat a method and path", () => {
    const seen = new Map<string, string>();
    for (const [name, route] of all) {
      const key = `${route.method} ${route.path.replace(/:[A-Za-z]+/g, ":")}`;
      expect(seen.get(key), `${name} repeats ${seen.get(key)}`).toBeUndefined();
      seen.set(key, name);
    }
  });

  it("declare params exactly for the path's segments", () => {
    for (const [name, route] of all) {
      const segments = [...route.path.matchAll(/:([A-Za-z]+)/g)].map((match) => match[1]);
      const shape = (route.params as { shape?: Record<string, unknown> } | undefined)?.shape ?? {};
      expect(Object.keys(shape).sort(), name).toEqual(segments.sort());
    }
  });

  it("keep sign-in and health public, and administration to administrators", () => {
    const access = new Map(all.map(([name, route]) => [name, route.access ?? "user"]));
    expect(access.get("authRoutes.signIn")).toBe("public");
    expect(access.get("healthRoutes.ready")).toBe("public");
    expect(access.get("permissionRoutes.replaceData")).toBe("admin");
    expect(access.get("datasourceRoutes.create")).toBe("admin");
    expect(access.get("userRoutes.update")).toBe("admin");
    expect(access.get("questionRoutes.get")).toBe("user");
  });
});

describe("toRelationInfo", () => {
  it("gives the query library a table's active fields in order, keys as references", () => {
    const field = (
      name: string,
      position: number,
      extra: Partial<TableWithFields["fields"][number]> = {},
    ) => ({
      id: `00000000-0000-7000-8000-00000000000${position}`,
      name,
      displayName: name,
      description: null,
      databaseType: "int",
      baseType: "integer" as const,
      semanticType: null,
      temporalStorage: null,
      position,
      nullable: true,
      primaryKey: false,
      declaredPrimaryKey: false,
      foreignKey: null,
      visibility: "visible" as const,
      display: null,
      fingerprint: null,
      active: true,
      ...extra,
    });
    const table: TableWithFields = {
      id: "00000000-0000-7000-8000-0000000000aa",
      datasourceId: "00000000-0000-7000-8000-0000000000bb",
      schema: "public",
      name: "orders",
      displayName: "Orders",
      description: null,
      kind: "table",
      visible: true,
      active: true,
      rowEstimate: 4_000_000_000,
      partitionKey: [],
      sortKey: [],
      mainTime: "created_at",
      fields: [
        field("customer_id", 2, {
          foreignKey: { schema: "public", table: "customers", column: "id", declaredBy: "admin" },
        }),
        field("id", 1, { primaryKey: true }),
        field("gone", 3, { active: false }),
      ],
    };
    const relation = core.toRelationInfo({ ...table, large: true });
    expect(relation).toMatchObject({ schema: "public", name: "orders", displayName: "Orders" });
    // What decides how a question on it opens.
    expect(relation).toMatchObject({ large: true, mainTime: "created_at" });
    expect(core.toRelationInfo(table)).not.toHaveProperty("large");
    expect(relation.columns.map((column) => column.name)).toEqual(["id", "customer_id"]);
    expect(relation.columns[1]?.foreignKey).toEqual({
      schema: "public",
      table: "customers",
      column: "id",
    });
    expect(core.relationInfoSchema.safeParse(relation).success).toBe(true);
  });
});

describe("the settings that say how large tables open", () => {
  const settings = (changes: Record<string, unknown>) =>
    core.instanceSettingsSchema.safeParse({ ...core.DEFAULT_INSTANCE_SETTINGS, ...changes })
      .success;

  it("take a number of rows, or none, and a period of days or longer", () => {
    expect(settings({})).toBe(true);
    expect(settings({ largeTableRows: null })).toBe(true);
    expect(settings({ largeTableRows: 1 })).toBe(true);
    for (const rows of [0, -1, 1.5, "10"]) expect(settings({ largeTableRows: rows })).toBe(false);
    expect(settings({ largeTablePeriod: { amount: 1, unit: "quarter" } })).toBe(true);
    for (const period of [
      null,
      { amount: 0, unit: "day" },
      { amount: 2.5, unit: "day" },
      { amount: "30", unit: "day" },
      // The builder's own periods are of days or longer.
      { amount: 6, unit: "hour" },
    ]) {
      expect(settings({ largeTablePeriod: period })).toBe(false);
    }
  });

  it("take of each unit only as many as start where every engine still holds a time", () => {
    // The clock goes on from here, and the start of a period with it; the farthest zones' days.
    const now = Date.parse("2025-12-25T00:00:00Z");
    // The earliest date and time ClickHouse holds, the latest of the engines' earliest.
    const earliest = Date.parse("1900-01-01T00:00:00Z");
    const units = Object.entries(core.LARGE_TABLE_PERIOD_LIMITS) as [core.TimeUnit, number][];
    expect(units.map(([unit]) => unit)).toEqual(["day", "week", "month", "quarter", "year"]);
    for (const [unit, amount] of units) {
      expect([unit, settings({ largeTablePeriod: { amount, unit } })]).toEqual([unit, true]);
      expect([unit, settings({ largeTablePeriod: { amount: amount + 1, unit } })]).toEqual([
        unit,
        false,
      ]);
      for (const zone of ["Pacific/Kiritimati", "Pacific/Niue"]) {
        const { from } = core.resolveDateRange(
          { type: "relative", direction: "last", amount, unit, includeCurrent: true },
          now,
          zone,
        );
        expect(from).toBeGreaterThan(earliest);
      }
    }
    // What was saved, and then no question could run.
    for (const unit of ["quarter", "year"]) {
      expect(settings({ largeTablePeriod: { amount: 10_000, unit } })).toBe(false);
    }
  });
});

describe("a stored visualization", () => {
  it("says the version of its settings as a whole number from 1, or leaves it out", () => {
    const read = (version: unknown) =>
      core.visualizationSchema.safeParse({ type: "bar", settings: {}, version }).success;
    expect([undefined, 1, 2].map(read)).toEqual([true, true, true]);
    expect([0, -1, 1.5, "2"].map(read)).toEqual([false, false, false, false]);
  });
});
