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
      rowEstimate: null,
      partitionKey: [],
      sortKey: [],
      fields: [
        field("customer_id", 2, {
          foreignKey: { schema: "public", table: "customers", column: "id", declaredBy: "admin" },
        }),
        field("id", 1, { primaryKey: true }),
        field("gone", 3, { active: false }),
      ],
    };
    const relation = core.toRelationInfo(table);
    expect(relation).toMatchObject({ schema: "public", name: "orders", displayName: "Orders" });
    expect(relation.columns.map((column) => column.name)).toEqual(["id", "customer_id"]);
    expect(relation.columns[1]?.foreignKey).toEqual({
      schema: "public",
      table: "customers",
      column: "id",
    });
    expect(core.relationInfoSchema.safeParse(relation).success).toBe(true);
  });
});
