import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSampleDatabase, sqliteDriver } from "@novi/connectors";
import {
  attr,
  call,
  col,
  type DataGrant,
  DataGrantIndex,
  type DataPermissions,
  datasourceRoutes,
  type EffectiveAccess,
  type Expr,
  grantChangesNothing,
  groupsLiftingPolicy,
  lit,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resolveGroupSourceAccess,
  resultRows,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runError, runEvents } from "./support/sample-world.ts";
import {
  changePerson,
  createTestServer,
  makeGroup,
  type TestClient,
  type TestServer,
} from "./support/server.ts";
import { listedTables } from "./support/tables.ts";

/**
 * Each rule of "Combining grants" (docs/architecture.md), set up on one
 * data source over the real SQLite driver and the sample database, and
 * answered three ways that must agree:
 *
 * - what the permissions screen says: the data grants as its route reads
 *   them, with the notes it shows beside a policy (`liftedPolicies`) and
 *   the facts its sentences read from core (`resolveGroupSourceAccess`,
 *   `grantChangesNothing`, `groupsLiftingPolicy`);
 * - what the explanation of one person's access says (its route);
 * - what the server does when that person runs a query.
 *
 * Everyone has no grant on the source, so each person has only what their
 * groups give.
 */

let server: TestServer;
let sample: DatabaseSync;
let dir: string;
let admin: TestClient;
let sourceId: string;
const tables: Record<"customers" | "orders", string> = { customers: "", orders: "" };
const groups: Record<string, string> = {};
const people: Record<string, { client: TestClient; id: string }> = {};
let permissions: DataPermissions;

const SWEDEN = "Sweden";
const INDIA = "India";
const country = col("country");

/** The groups, each made for one rule, with their grants. */
function grantsOf(): DataGrant[] {
  const grant = (
    group: string,
    scope: DataGrant["scope"],
    level: DataGrant["level"],
    extra: Partial<DataGrant> = {},
  ): DataGrant => ({
    groupId: groups[group] ?? "",
    datasourceId: sourceId,
    scope,
    level,
    ...extra,
  });
  const source = { kind: "source" } as const;
  const customers = { kind: "table", tableId: tables.customers } as const;
  const orders = { kind: "table", tableId: tables.orders } as const;
  const limited = (group: string, rowPolicy: Expr, level: DataGrant["level"] = "query") =>
    grant(group, customers, level, { rowPolicy });
  return [
    // Within a group, the most specific grant applies.
    grant("Specific", source, "query"),
    grant("Specific", orders, "none"),
    // Across groups, the most permissive; no deny.
    grant("OrdersQuery", orders, "query"),
    grant("Denies", source, "none"),
    // Rows as a union; a policy another group lifts.
    limited("Sweden", call("=", [country, lit(SWEDEN)])),
    limited("India", call("=", [country, lit(INDIA)])),
    grant("AllCustomers", customers, "view"),
    // Attributes: missing, several values with =, !=, in, and elsewhere.
    limited("ByAttribute", call("=", [country, attr("country")])),
    limited("NotByAttribute", call("!=", [country, attr("country")])),
    limited("InAttribute", call("in", [country, attr("country")])),
    limited("ContainsAttribute", call("contains", [country, attr("country")])),
    // An attribute compared with a number.
    limited("ByNumber", call("=", [col("id"), attr("customer")])),
    // SQL needs the whole source: lowered by a narrower grant, or a policy.
    grant("SqlNarrowed", source, "query", { native: true }),
    grant("SqlNarrowed", orders, "view"),
    grant("SqlClosed", source, "query", { native: true }),
    grant("SqlClosed", orders, "none"),
    grant("SqlPolicy", source, "query", { native: true }),
    limited("SqlPolicy", call("=", [country, lit(SWEDEN)])),
    grant("SqlWhole", source, "query", { native: true }),
  ];
}

/** Who is in which groups, and their attributes. */
const PEOPLE: Record<string, { groups: string[]; attributes?: Record<string, unknown> }> = {
  specific: { groups: ["Specific"] },
  across: { groups: ["Specific", "OrdersQuery"] },
  noDeny: { groups: ["Denies", "OrdersQuery"] },
  union: { groups: ["Sweden", "India"] },
  lifted: { groups: ["Sweden", "AllCustomers"] },
  lacks: { groups: ["ByAttribute"] },
  several: { groups: ["ByAttribute"], attributes: { country: [SWEDEN, INDIA] } },
  severalNot: { groups: ["NotByAttribute"], attributes: { country: [SWEDEN, INDIA] } },
  severalIn: { groups: ["InAttribute"], attributes: { country: [SWEDEN, INDIA] } },
  severalElsewhere: { groups: ["ContainsAttribute"], attributes: { country: [SWEDEN, INDIA] } },
  oneElsewhere: { groups: ["ContainsAttribute"], attributes: { country: "Swed" } },
  // As an administrator's form writes numbers a double would change: text of their digits.
  numberAsText: { groups: ["ByNumber"], attributes: { customer: "7.0" } },
  // More digits than a double keeps, and a whole number the engine holds: exact, and no customer's.
  numberExact: { groups: ["ByNumber"], attributes: { customer: "9007199254740993" } },
  // More digits than the engine holds at all.
  numberTooExact: { groups: ["ByNumber"], attributes: { customer: "9007199254740990.5" } },
  numbersMixed: { groups: ["ByNumber"], attributes: { customer: ["7.0", 8] } },
  notANumber: { groups: ["ByNumber"], attributes: { customer: "seven" } },
  numberForText: { groups: ["ByAttribute"], attributes: { country: 42 } },
  sqlNarrowed: { groups: ["SqlNarrowed"] },
  sqlClosed: { groups: ["SqlClosed"] },
  sqlPolicy: { groups: ["SqlPolicy"] },
  sqlWhole: { groups: ["SqlWhole"] },
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-combining-"));
  const path = join(dir, "sample.sqlite");
  await createSampleDatabase(path, { now: new Date("2026-03-02T09:00:00Z").getTime() });
  sample = new DatabaseSync(path, { readOnly: true });
  server = await createTestServer({ engines: [{ driver: sqliteDriver(), dialect: sqlite }] });
  admin = await server.setupAdmin();
  sourceId = (
    await admin.ok(datasourceRoutes.create, {
      body: { name: "Shop", engine: "sqlite", settings: { path }, access: "none" },
    })
  ).id;
  await server.services.jobs.runDue();
  const listed = { tables: await listedTables(admin, sourceId) };
  for (const name of ["customers", "orders"] as const) {
    tables[name] = listed.tables.find((table) => table.name === name)?.id ?? "";
  }
  for (const name of new Set(Object.values(PEOPLE).flatMap((person) => person.groups))) {
    groups[name] = await makeGroup(admin, name);
  }
  const read = await admin.ok(permissionRoutes.data, { params: { id: sourceId } });
  permissions = await admin.ok(permissionRoutes.replaceData, {
    params: { id: sourceId },
    body: { revision: read.revision, grants: grantsOf() },
  });
  for (const [key, person] of Object.entries(PEOPLE)) {
    const client = await server.addUser(admin, {
      email: `${key.toLowerCase()}@example.com`,
      name: key,
      groupIds: person.groups.map((name) => groups[name] ?? ""),
    });
    const id = (await client.me()).user.id;
    if (person.attributes) {
      await changePerson(admin, id, { attributes: person.attributes as never });
    }
    people[key] = { client, id };
  }
});

afterAll(async () => {
  sample?.close();
  await server?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// -- The three answers -----------------------------------------------------

/** What the screen says of a group's sentence on the whole source: its level and whether it claims SQL. */
function sentence(group: string) {
  const { level, native, loweredBy } = resolveGroupSourceAccess(
    permissions.grants,
    groups[group] ?? "",
    sourceId,
  );
  return { level, native, sqlTakenBy: loweredBy.length };
}

/** The groups the screen names beside a group's policy on customers, as lifting it. */
function liftedBy(group: string): string[] {
  const lifted = permissions.liftedPolicies.find(
    (each) => each.groupId === groups[group] && each.tableId === tables.customers,
  );
  return (lifted?.liftedBy ?? []).map((each) => each.name);
}

/** The explanation of one person's access to a table, in group names. */
async function explained(person: string): Promise<EffectiveAccess> {
  return admin.ok(permissionRoutes.explain, {
    params: { id: sourceId, userId: people[person]?.id ?? "" },
  });
}

async function tableExplained(person: string, table: "customers" | "orders") {
  const access = await explained(person);
  const one = access.tables.find((each) => each.tableId === tables[table]);
  if (!one) throw new Error(`No ${table} in the explanation.`);
  return {
    level: one.level,
    levelBy: one.levelBy.map((group) => group.name),
    rows: one.rows,
    rowsBy: one.rowsBy.map((group) => group.name),
    ...(one.problem === null ? {} : { problem: one.problem }),
  };
}

const structured = (table: string, stage: StructuredQuery["stages"][number]): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: sourceId,
  source: { type: "table", schema: null, table },
  stages: [stage],
});
/** Customers counted by country. */
const countryCounts = () =>
  structured("customers", {
    breakouts: [{ name: "country", expr: country }],
    aggregations: [{ name: "count", expr: call("count", []) }],
    orderBy: [{ by: { type: "output", name: "country" }, direction: "asc" }],
  });
/** Orders counted. */
const orderCount = () =>
  structured("orders", { aggregations: [{ name: "count", expr: call("count", []) }] });
/** Customers counted, in SQL. */
const nativeCount = (): Query => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: sourceId,
  text: "SELECT count(*) AS count FROM customers",
  tags: [],
});

/** A run's rows, or the code it was refused with. */
function answered(events: Awaited<ReturnType<typeof runEvents>>): unknown {
  const error = events.find((event) => event.type === "error");
  if (error?.type === "error") return error.error.code;
  const result = events.find((event) => event.type === "result");
  if (result?.type !== "result") throw new Error("The run gave no result.");
  return resultRows(result.result);
}

/** What the server does when the person runs a query: its rows, or the code it is refused with. */
async function runs(person: string, query: Query): Promise<unknown> {
  const client = people[person]?.client;
  if (!client) throw new Error(`No ${person}.`);
  return answered(await runEvents(client, runRoutes.adHoc, { body: { query } }));
}

/** The same, of a question an administrator saved, run as saved. */
async function runsSaved(person: string, id: string): Promise<unknown> {
  const client = people[person]?.client;
  if (!client) throw new Error(`No ${person}.`);
  return answered(await runEvents(client, runRoutes.question, { params: { id }, body: {} }));
}

/** Customers counted by country straight from the file, for the countries given (all when absent). */
function expectedCountries(keep?: (name: string) => boolean) {
  const rows = sample
    .prepare("SELECT country, count(*) AS count FROM customers GROUP BY country ORDER BY country")
    .all() as { country: string; count: number }[];
  return rows.filter((row) => keep?.(row.country) ?? true);
}

// -- The rules -------------------------------------------------------------

describe("combining grants: the screen, the explanation, and the server agree", () => {
  it("within a group, the most specific grant applies", async () => {
    // Screen: Specific builds on the source, with Orders an exception it cannot see.
    expect(sentence("Specific")).toEqual({ level: "none", native: false, sqlTakenBy: 1 });
    expect(
      permissions.grants.filter((grant) => grant.groupId === groups.Specific).map((g) => g.level),
    ).toEqual(["query", "none"]);
    expect(await tableExplained("specific", "orders")).toEqual({
      level: "none",
      levelBy: [],
      rows: "none",
      rowsBy: [],
    });
    expect(await tableExplained("specific", "customers")).toEqual({
      level: "query",
      levelBy: ["Specific"],
      rows: "all",
      rowsBy: ["Specific"],
    });
    // A table they may not see is refused as one that does not exist.
    expect(await runs("specific", orderCount())).toBe("invalid-query");
    expect(await runs("specific", countryCounts())).toEqual(expectedCountries());
  });

  it("across groups, the most permissive applies", async () => {
    expect(await tableExplained("across", "orders")).toEqual({
      level: "query",
      levelBy: ["OrdersQuery"],
      rows: "all",
      rowsBy: ["OrdersQuery"],
    });
    const orders = sample.prepare("SELECT count(*) AS count FROM orders").all();
    expect(await runs("across", orderCount())).toEqual(orders);
  });

  it("none in one group is no deny", async () => {
    expect(sentence("Denies")).toEqual({ level: "none", native: false, sqlTakenBy: 0 });
    expect(await tableExplained("noDeny", "orders")).toMatchObject({
      level: "query",
      levelBy: ["OrdersQuery"],
    });
    expect(await tableExplained("noDeny", "customers")).toMatchObject({ level: "none" });
    expect(await runs("noDeny", orderCount())).toEqual(
      sample.prepare("SELECT count(*) AS count FROM orders").all(),
    );
    expect(await runs("noDeny", countryCounts())).toBe("invalid-query");
  });

  it("rows are the union of what each group shows", async () => {
    // Screen: neither policy lifts the other.
    expect(liftedBy("Sweden")).not.toContain("India");
    expect(liftedBy("India")).not.toContain("Sweden");
    expect(await tableExplained("union", "customers")).toEqual({
      level: "query",
      levelBy: ["India", "Sweden"],
      rows: "limited",
      rowsBy: ["India", "Sweden"],
    });
    expect(await runs("union", countryCounts())).toEqual(
      expectedCountries((name) => name === SWEDEN || name === INDIA),
    );
  });

  it("a policy another group lifts limits nothing, and the group that lets them build is named", async () => {
    // Screen: beside Sweden's policy, AllCustomers is named as lifting it.
    expect(liftedBy("Sweden")).toContain("AllCustomers");
    const sweden = permissions.grants.find(
      (grant) => grant.groupId === groups.Sweden && grant.rowPolicy !== undefined,
    );
    if (!sweden) throw new Error("No policy for Sweden.");
    expect(
      groupsLiftingPolicy(new DataGrantIndex(permissions.grants), sweden, {
        tableId: tables.customers,
        schema: null,
      }),
    ).toContain(groups.AllCustomers);
    expect(await tableExplained("lifted", "customers")).toEqual({
      level: "query",
      levelBy: ["Sweden"],
      rows: "all",
      rowsBy: ["AllCustomers"],
    });
    expect(await runs("lifted", countryCounts())).toEqual(expectedCountries());
  });

  it("an attribute a person lacks matches no rows", async () => {
    expect(await tableExplained("lacks", "customers")).toEqual({
      level: "query",
      levelBy: ["ByAttribute"],
      rows: "limited",
      rowsBy: ["ByAttribute"],
    });
    expect(await runs("lacks", countryCounts())).toEqual([]);
  });

  it("an attribute with several values matches any of them with =, none with !=, any with in", async () => {
    const both = (name: string) => name === SWEDEN || name === INDIA;
    for (const person of ["several", "severalNot", "severalIn"]) {
      expect(await tableExplained(person, "customers")).toMatchObject({
        level: "query",
        rows: "limited",
      });
    }
    expect(await runs("several", countryCounts())).toEqual(expectedCountries(both));
    expect(await runs("severalNot", countryCounts())).toEqual(
      expectedCountries((name) => !both(name)),
    );
    expect(await runs("severalIn", countryCounts())).toEqual(expectedCountries(both));
  });

  it("an attribute with several values used anywhere else refuses the run; one value does not", async () => {
    const error = await runError(people.severalElsewhere?.client as TestClient, runRoutes.adHoc, {
      body: { query: countryCounts() },
    });
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/holds several values/);
    // The explanation says what the grants give, and that the run is refused, in the run's words.
    expect(await tableExplained("severalElsewhere", "customers")).toEqual({
      level: "query",
      levelBy: ["ContainsAttribute"],
      rows: "limited",
      rowsBy: ["ContainsAttribute"],
      problem: error.message,
    });
    expect(await tableExplained("oneElsewhere", "customers")).not.toHaveProperty("problem");
    expect(await runs("oneElsewhere", countryCounts())).toEqual(
      expectedCountries((name) => name.includes("Swed")),
    );
  });

  it("an attribute is read as what the policy compares it with", async () => {
    const countriesOf = (...ids: number[]) =>
      sample
        .prepare(
          `SELECT country, count(*) AS count FROM customers WHERE id IN (${ids.join(", ")})
           GROUP BY country ORDER BY country`,
        )
        .all();
    // Text of a number against a number column: that number, exactly.
    expect(await runs("numberAsText", countryCounts())).toEqual(countriesOf(7));
    expect(await runs("numbersMixed", countryCounts())).toEqual(countriesOf(7, 8));
    // No customer has it: no rows, and no refusal for holding more digits than a double.
    expect(await runs("numberExact", countryCounts())).toEqual([]);
    // A number against a text column: its text.
    expect(await runs("numberForText", countryCounts())).toEqual([]);
    // Text that is no number against a number column cannot be applied, and says which attribute.
    const error = await runError(people.notANumber?.client as TestClient, runRoutes.adHoc, {
      body: { query: countryCounts() },
    });
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/compares a number with the attribute "customer"/);
    // The explanation says so of that person, and of no one whose value can be read.
    expect(await tableExplained("notANumber", "customers")).toMatchObject({
      rows: "limited",
      problem: error.message,
    });
    for (const person of ["numberAsText", "numbersMixed", "numberExact", "numberForText"]) {
      expect(await tableExplained(person, "customers")).not.toHaveProperty("problem");
    }
  });

  it("an attribute's number the engine cannot hold refuses the run as the policy's, never rounded", async () => {
    const error = await runError(people.numberTooExact?.client as TestClient, runRoutes.adHoc, {
      body: { query: countryCounts() },
    });
    // The person's question is not at fault, and the number is an administrator's to correct.
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(
      /compares a number with the attribute "customer", whose value 9007199254740990\.5 this data source cannot hold exactly/,
    );
    expect(await tableExplained("numberTooExact", "customers")).toMatchObject({
      rows: "limited",
      problem: error.message,
    });
  });

  it("SQL needs the whole source: a narrower grant or a policy takes it away", async () => {
    // Screen: each group's sentence claims SQL only where its grants come to it.
    expect(sentence("SqlWhole")).toEqual({ level: "query", native: true, sqlTakenBy: 0 });
    expect(sentence("SqlNarrowed")).toEqual({ level: "view", native: false, sqlTakenBy: 1 });
    expect(sentence("SqlClosed")).toEqual({ level: "none", native: false, sqlTakenBy: 1 });
    expect(sentence("SqlPolicy")).toEqual({ level: "none", native: false, sqlTakenBy: 1 });
    // Explanation.
    expect((await explained("sqlWhole")).source).toEqual({ level: "query", native: true });
    expect((await explained("sqlNarrowed")).source).toEqual({ level: "view", native: false });
    expect((await explained("sqlClosed")).source).toEqual({ level: "none", native: false });
    expect((await explained("sqlPolicy")).source).toEqual({ level: "none", native: false });
    // Server.
    const all = sample.prepare("SELECT count(*) AS count FROM customers").all();
    const { id: savedSql } = await admin.ok(questionRoutes.create, {
      body: { name: "Customers in SQL", collectionId: ROOT_COLLECTION_ID, query: nativeCount() },
    });
    expect(await runs("sqlWhole", nativeCount())).toEqual(all);
    expect(await runs("sqlNarrowed", nativeCount())).toBe("forbidden");
    expect(await runs("sqlClosed", nativeCount())).toBe("forbidden");
    expect(await runs("sqlPolicy", nativeCount())).toBe("forbidden");
    // A saved question written in SQL needs only to see the whole source.
    expect(await runsSaved("sqlWhole", savedSql)).toEqual(all);
    expect(await runsSaved("sqlNarrowed", savedSql)).toEqual(all);
    expect(await runsSaved("sqlClosed", savedSql)).toBe("forbidden");
    expect(await runsSaved("sqlPolicy", savedSql)).toBe("forbidden");
    // What is still theirs is still given.
    expect(await runs("sqlNarrowed", countryCounts())).toEqual(expectedCountries());
    expect(await runs("sqlNarrowed", orderCount())).toBe("forbidden");
    expect(await runs("sqlPolicy", countryCounts())).toEqual(
      expectedCountries((name) => name === SWEDEN),
    );
  });

  it("marks no grant here as giving what its wider grant gives", () => {
    for (const grant of permissions.grants) {
      expect(grantChangesNothing(permissions.grants, grant, null)).toBe(false);
    }
  });
});
