import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

/**
 * The two statements of the guide to Databricks (docs/running.md) that list
 * what an account may do besides reading, run as they are written on
 * relations with the columns Databricks' reference gives them
 * ("INFORMATION_SCHEMA"): each right and each owner that can change data or
 * files is in their answer, whoever has it.
 */

const GUIDE = readFileSync(new URL("../../../docs/running.md", import.meta.url), "utf8");

/** What a relation of rights has beside the columns that say on what. */
const RIGHTS = ["grantor", "grantee", "privilege_type", "is_grantable", "inherited_from"];

/** Each relation of the information schema the statements read, with the columns it is told apart by. */
const RELATIONS: Record<string, string[]> = {
  metastore_privileges: [...RIGHTS, "metastore_id"],
  catalog_privileges: [...RIGHTS, "catalog_name"],
  schema_privileges: [...RIGHTS, "catalog_name", "schema_name"],
  table_privileges: [...RIGHTS, "table_catalog", "table_schema", "table_name"],
  volume_privileges: [...RIGHTS, "volume_catalog", "volume_schema", "volume_name"],
  routine_privileges: [
    ...RIGHTS,
    ...["specific_catalog", "specific_schema", "specific_name"],
    ...["routine_catalog", "routine_schema", "routine_name"],
  ],
  external_location_privileges: [...RIGHTS, "external_location_name"],
  storage_credential_privileges: [...RIGHTS, "storage_credential_name"],
  connection_privileges: [...RIGHTS, "connection_name"],
  metastores: ["metastore_id", "metastore_name", "metastore_owner"],
  catalogs: ["catalog_name", "catalog_owner"],
  schemata: ["catalog_name", "schema_name", "schema_owner"],
  tables: ["table_catalog", "table_schema", "table_name", "table_type", "table_owner"],
  volumes: ["volume_catalog", "volume_schema", "volume_name", "volume_type", "volume_owner"],
  external_locations: ["external_location_name", "external_location_owner", "url"],
  storage_credentials: ["storage_credential_name", "storage_credential_owner"],
  connections: ["connection_name", "connection_type", "connection_owner"],
};

/** The guide's statements that read `system.information_schema`. */
const statements = [...GUIDE.matchAll(/```sql\n([\s\S]*?)```/g)]
  .map(([, text = ""]) => text)
  .filter((text) => text.includes("system.information_schema."));

/** Runs one of them where the relations hold `rows`: each a relation, and what it says. */
function run(text: string, rows: [string, Record<string, string>][]) {
  const database = new DatabaseSync(":memory:");
  for (const [relation, columns] of Object.entries(RELATIONS)) {
    database.exec(`CREATE TABLE ${relation} (${columns.join(", ")})`);
  }
  for (const [relation, row] of rows) {
    const names = Object.keys(row);
    const places = names.map(() => "?").join(", ");
    const insert = `INSERT INTO ${relation} (${names.join(", ")}) VALUES (${places})`;
    database.prepare(insert).run(...Object.values(row));
  }
  return database.prepare(text.replaceAll("system.information_schema.", "")).all();
}

const APPLICATION = "fab9e00e-ca35-11ec-9d64-0242ac120002";
const [rights = "", owners = ""] = statements;

it("lists every right that can change data or files, whoever has it", () => {
  expect(statements).toHaveLength(2);
  const at = { inherited_from: "NONE" };
  const volume = { volume_catalog: "main", volume_schema: "sales", volume_name: "files" };
  const routine = { specific_catalog: "main", specific_schema: "sales", specific_name: "margin" };
  const found = run(rights, [
    ["volume_privileges", { ...at, ...volume, grantee: "writers", privilege_type: "WRITE_VOLUME" }],
    ["volume_privileges", { ...at, ...volume, grantee: "writers", privilege_type: "READ VOLUME" }],
    ["routine_privileges", { ...at, ...routine, grantee: APPLICATION, privilege_type: "EXECUTE" }],
    [
      "external_location_privileges",
      {
        ...at,
        external_location_name: "landing",
        grantee: "account users",
        privilege_type: "WRITE FILES",
      },
    ],
    [
      "storage_credential_privileges",
      {
        ...at,
        storage_credential_name: "role",
        grantee: APPLICATION,
        privilege_type: "WRITE FILES",
      },
    ],
    // A group whose name looks like a person's address, on what the table inherits it from.
    [
      "table_privileges",
      {
        ...{ table_catalog: "main", table_schema: "sales", table_name: "orders" },
        ...{ grantee: "data@example.test", privilege_type: "MODIFY", inherited_from: "SCHEMA" },
      },
    ],
    [
      "schema_privileges",
      {
        ...at,
        catalog_name: "main",
        schema_name: "default",
        grantee: "users",
        privilege_type: "CREATE_TABLE",
      },
    ],
    [
      "catalog_privileges",
      { ...at, catalog_name: "main", grantee: "writers", privilege_type: "ALL PRIVILEGES" },
    ],
    [
      "metastore_privileges",
      { ...at, metastore_id: "m1", grantee: "writers", privilege_type: "CREATE CATALOG" },
    ],
    [
      "connection_privileges",
      { ...at, connection_name: "crm", grantee: APPLICATION, privilege_type: "USE_CONNECTION" },
    ],
    // What reading takes is left out, however it is written.
    [
      "catalog_privileges",
      { ...at, catalog_name: "main", grantee: APPLICATION, privilege_type: "USE_CATALOG" },
    ],
    [
      "schema_privileges",
      {
        ...at,
        catalog_name: "main",
        schema_name: "sales",
        grantee: APPLICATION,
        privilege_type: "SELECT",
      },
    ],
  ]);
  expect(found.map((row) => [row.grantee, row.privilege, row.kind, row.place])).toEqual([
    ["account users", "WRITE FILES", "external location", "landing"],
    ["data@example.test", "MODIFY", "table", "main.sales.orders"],
    [APPLICATION, "USE CONNECTION", "connection", "crm"],
    [APPLICATION, "EXECUTE", "routine", "main.sales.margin"],
    [APPLICATION, "WRITE FILES", "storage credential", "role"],
    ["users", "CREATE TABLE", "schema", "main.default"],
    ["writers", "ALL PRIVILEGES", "catalog", "main"],
    ["writers", "CREATE CATALOG", "metastore", "m1"],
    ["writers", "READ VOLUME", "volume", "main.sales.files"],
    ["writers", "WRITE VOLUME", "volume", "main.sales.files"],
  ]);
});

it("lists whoever owns anything the information schema gives an owner", () => {
  const owned: [string, Record<string, string>][] = [
    ["metastores", { metastore_name: "eu", metastore_owner: "admins@example.test" }],
    ["catalogs", { catalog_name: "main", catalog_owner: APPLICATION }],
    ["schemata", { catalog_name: "main", schema_name: "sales", schema_owner: APPLICATION }],
    ...["orders", "lines"].map((name): [string, Record<string, string>] => [
      "tables",
      { table_catalog: "main", table_schema: "sales", table_name: name, table_owner: "writers" },
    ]),
    [
      "volumes",
      {
        ...{ volume_catalog: "main", volume_schema: "sales", volume_name: "files" },
        volume_owner: "writers",
      },
    ],
    [
      "external_locations",
      { external_location_name: "landing", external_location_owner: "writers" },
    ],
    [
      "storage_credentials",
      { storage_credential_name: "role", storage_credential_owner: "writers" },
    ],
    ["connections", { connection_name: "crm", connection_owner: "writers" }],
  ];
  const found = run(owners, owned);
  expect(found.map((row) => [row.owner, row.kind, row.owned, row.one])).toEqual([
    ["admins@example.test", "metastore", 1, "eu"],
    [APPLICATION, "catalog", 1, "main"],
    [APPLICATION, "schema", 1, "main.sales"],
    ["writers", "connection", 1, "crm"],
    ["writers", "external location", 1, "landing"],
    ["writers", "storage credential", 1, "role"],
    ["writers", "table", 2, "main.sales.lines"],
    ["writers", "volume", 1, "main.sales.files"],
  ]);
});
