import type { FieldOrigin, Parameter, Question, TableMetadata, TemplateTag } from "@novi/core";
import { newQuery } from "@novi/query";
import { describe, expect, it } from "vitest";
import {
  type DashboardColumn,
  dashboardColumns,
  type FilterCard,
  filteredBy,
  filterMoved,
  newFilter,
  offeredColumns,
} from "../../src/features/dashboards/filterbar/columns.ts";
import { cardTargets } from "../../src/features/dashboards/wiring.ts";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { customers, DATASOURCE, datasource, orders } from "../questions/fixtures.tsx";
import { columnTarget, parameter } from "./fixtures.ts";

/** The columns a dashboard's filters are made from, and the column a filter filters. */

/** Goods sent to one address and paid for from another. */
const addresses: TableMetadata = {
  ...customers,
  name: "addresses",
  displayName: "Addresses",
  fields: customers.fields.map((field) =>
    field.name === "country" ? { ...field, semanticType: "country" } : field,
  ),
};
const [, customerKey] = orders.fields;
if (!customerKey) throw new Error("The orders have no key to their customer.");
const shipments: TableMetadata = {
  ...orders,
  name: "shipments",
  displayName: "Shipments",
  fields: ["ship_to_id", "bill_to_id"].map((name) => ({
    ...customerKey,
    name,
    displayName: name === "ship_to_id" ? "Ship to" : "Bill to",
    foreignKey: { schema: null, table: "addresses", column: "id", declaredBy: "database" },
  })),
};
const LEDGER = "0193a000-0000-7000-8000-0000000000c1";

/** Whether the person may know what the data sources are called. */
let knownSources = true;
const card = (id: string, query: Question["query"], wired: FilterCard["wiring"] = []) => {
  const source = { ...datasource, id: query.datasourceId, name: "Shop" };
  if (query.datasourceId === LEDGER) source.name = "Ledger";
  const tables = [orders, customers, addresses, shipments].map((table) => ({
    ...table,
    datasourceId: query.datasourceId,
  }));
  const metadata =
    query.type === "structured" ? questionMetadata(source, tables, {}, [source]) : undefined;
  return {
    id,
    wiring: wired,
    question: { id: `of ${id}`, name: `Question ${id}` },
    targets: cardTargets({ query }, metadata, knownSources ? source.name : undefined),
  } satisfies FilterCard;
};
const reading = (id: string, table: string, wired?: FilterCard["wiring"], source = DATASOURCE) =>
  card(id, newQuery(source, { type: "table", schema: null, table }), wired);
const bySql = (
  id: string,
  tag: Partial<TemplateTag>,
  wired?: FilterCard["wiring"],
  datasourceId = DATASOURCE,
) =>
  card(
    id,
    {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId,
      text: "select * from orders where {{state}}",
      tags: [{ name: "state", type: "text", kind: "value", ...tag }],
    },
    wired,
  );

const offered = (cards: FilterCard[], current?: Parameter) =>
  offeredColumns(dashboardColumns(cards), current);
const listed = (cards: FilterCard[]) =>
  offered(cards).map(({ column, wiring }) => [column.group, column.name, wiring.size]);
const named = (cards: FilterCard[], name: string, current?: Parameter) => {
  const found = offered(cards, current).find(({ column }) => column.name === name);
  if (!found) throw new Error(`No column is called ${name}.`);
  return found;
};
const status = parameter("Status", "text", {
  id: "status",
  multiple: true,
  values: { source: "targets" },
});
const wiredTo = (column: string, via?: string[]) => [
  {
    parameterId: "status",
    target: {
      type: "column" as const,
      stage: 0,
      column: { type: "column" as const, name: column, ...(via ? { via } : {}) },
    },
  },
];

describe("the columns a filter can be put on", () => {
  it("are by table, what most questions read first, then categories and dates, and keys last", () => {
    expect(
      listed([reading("a", "orders"), reading("b", "orders"), reading("c", "customers")]),
    ).toEqual([
      ["Orders", "Status", 2],
      ["Orders", "Created at", 2],
      ["Orders", "Total", 2],
      ["Orders", "Gift", 2],
      ["Orders", "ID", 2],
      ["Orders", "Customer ID", 2],
      // One row, though the orders reach it by a key and the customers have it.
      ["Customers", "Name", 3],
      ["Customers", "Country", 3],
      ["Customers", "ID", 3],
    ]);
  });

  it("put a category before what the table has first, and a key after what fewer cards have", () => {
    const id = { schema: null, table: "addresses", column: "id" };
    const byId = bySql("b", { kind: "field-filter", type: "number", field: id });
    expect(listed([byId, reading("a", "addresses")])).toEqual([
      ["Addresses", "Country", 1],
      ["Addresses", "Name", 1],
      ["Addresses", "ID", 2],
    ]);
  });

  it("make a filter of the kind their type gives, named after them", () => {
    const cards = [reading("a", "orders")];
    const made = (name: string) => newFilter(named(cards, name), "new", [status]);
    expect(made("Status")).toEqual({ ...status, id: "new", name: "Status 2", slug: "status-2" });
    expect(made("Total")).toMatchObject({ type: "number", values: { source: "targets" } });
    expect(made("Created at")).toMatchObject({ slug: "created-at", type: "date-range" });
    expect(made("Gift")).toMatchObject({ type: "boolean" });
  });

  it("are two where two tables only share a name, headed by what tells them apart", () => {
    const cards = [reading("a", "orders"), reading("b", "orders", [], LEDGER)];
    const rows = listed(cards).filter(([, name]) => name === "Status");
    expect(rows).toEqual([
      ["Orders (Shop)", "Status", 1],
      ["Orders (Ledger)", "Status", 1],
    ]);
  });

  it("are told apart in SQL alone too, by the question where the data source is not known", () => {
    const field = { schema: null, table: "orders", column: "status" };
    const headings = () =>
      listed([
        bySql("a", { kind: "field-filter", field }),
        bySql("b", { kind: "field-filter", field }, [], LEDGER),
      ]).map(([group]) => group);
    expect(headings()).toEqual(["Orders (Shop)", "Orders (Ledger)"]);
    knownSources = false;
    try {
      expect(headings()).toEqual(["Orders (Question a)", "Orders (Question b)"]);
    } finally {
      knownSources = true;
    }
  });

  it("leave out a card that reaches one two ways, and are each way where every card does", () => {
    const [sent, own] = [reading("a", "shipments"), reading("b", "addresses")];
    const country = named([sent, own], "Country");
    expect([...country.wiring.keys()]).toEqual(["b"]);
    const ways = listed([sent]).filter(([, name]) => String(name).endsWith("Country"));
    expect(ways).toEqual([
      ["Addresses", "Ship to → Country", 1],
      ["Addresses", "Bill to → Country", 1],
    ]);
  });

  it("hold the SQL's variables by name, and count a field filter with its column", () => {
    const created: FieldOrigin = { schema: null, table: "orders", column: "created_at" };
    const cards = [
      bySql("v", {}),
      bySql("f", { name: "when", kind: "field-filter", type: "date-range", field: created }),
      reading("a", "orders"),
    ];
    expect(listed(cards)).toContainEqual(["Orders", "Created at", 2]);
    expect(listed(cards).at(-1)).toEqual(["SQL variables", "state", 1]);
  });

  it("start with what a card's SQL takes: several values, one, or its own comparison", () => {
    const start = (...cards: FilterCard[]) => {
      const { asks, wiring } = named(cards, "state");
      return [asks.multiple === true, asks.operator, [...wiring.keys()]];
    };
    const one = bySql("one", {});
    const many = bySql("many", { multiple: true });
    expect(start(many)).toEqual([true, undefined, ["many"]]);
    expect(start(one)).toEqual([false, undefined, ["one"]]);
    // Never wired to a card that would refuse it.
    expect(start(one, many)).toEqual([true, undefined, ["many"]]);
    const field = { schema: null, table: "orders", column: "status" };
    const compared = bySql("own", { kind: "field-filter", operator: "contains", field });
    expect(named([compared], "Status").asks).toMatchObject({ type: "text", operator: "contains" });
  });

  it("hold a question's own calculations, said to be its own", () => {
    const query = newQuery(DATASOURCE, { type: "table", schema: null, table: "orders" });
    const margin = { name: "margin", expr: { type: "literal" as const, value: 2 } };
    query.stages[0] = { ...query.stages[0], custom: [margin] };
    const last = offered([card("a", query), reading("b", "orders")]).at(-1);
    expect(last?.column).toMatchObject({
      group: "Other columns",
      name: "Margin",
      detail: "Question a",
    });
    expect([...(last?.wiring.keys() ?? [])]).toEqual(["a"]);
  });
});

describe("the column a filter filters", () => {
  const filtered = (cards: FilterCard[], filter = status) =>
    filteredBy(filter, cards, dashboardColumns(cards));
  const kinds = (cards: FilterCard[], filter = status) =>
    Object.fromEntries([...filtered(cards, filter).exceptions].map(([id, { kind }]) => [id, kind]));

  it("is the one most cards are wired to, and the others stand out", () => {
    const name = wiredTo("name", ["customer_id"]);
    const cards = [
      reading("a", "orders", wiredTo("status")),
      reading("b", "orders", wiredTo("status")),
      reading("c", "orders", name),
      reading("d", "orders", wiredTo("gone")),
      reading("e", "orders"),
    ];
    const { column, count, exceptions } = filtered(cards);
    expect(column?.name).toBe("Status");
    // The wire that leads nowhere filters nothing; a card not wired at all is no exception.
    expect(count).toBe(3);
    expect(exceptions.get("c")).toMatchObject({ kind: "other", column: { name: "Name" } });
    expect(kinds(cards)).toEqual({ c: "other", d: "lost" });
  });

  it("is none where none leads, and every card then stands out", () => {
    const cards = [
      reading("a", "orders", wiredTo("status")),
      reading("b", "orders", wiredTo("name", ["customer_id"])),
    ];
    expect(filtered(cards).column).toBeUndefined();
    expect(filtered(cards).columns.map((column) => column.name)).toEqual(["Status", "Name"]);
    expect(kinds(cards)).toEqual({ a: "other", b: "other" });
  });

  it("does not count a card that could not be read, whose wire stands", () => {
    const read = reading("a", "orders", wiredTo("status"));
    const { targets: _targets, ...unread } = reading("b", "orders", wiredTo("status"));
    const cards = [read, { ...unread, failure: "Try again." }];
    expect(filtered(cards).count).toBe(1);
    expect(kinds(cards)).toEqual({ b: "unread" });
    // Nor one that is on its way, of which nothing is said yet.
    expect(filtered([read, unread]).count).toBe(1);
    expect(kinds([read, unread])).toEqual({});
  });

  it("says of a card that it reaches the column two ways, until one is chosen", () => {
    const own = reading("a", "addresses", wiredTo("country"));
    expect(kinds([own, reading("b", "shipments")])).toEqual({ b: "ways" });
    const chosen = reading("b", "shipments", wiredTo("country", ["bill_to_id"]));
    expect(kinds([own, chosen])).toEqual({});
  });
});

describe("a filter put on another column", () => {
  const moved = (filter: Parameter, to: string, { saved = false, wired = "status" } = {}) => {
    const cards = [reading("a", "orders", wired ? wiredTo(wired) : [])];
    const columns: DashboardColumn[] = dashboardColumns(cards);
    const from = filteredBy(filter, cards, columns);
    const parameters = [filter, parameter("Name", "text")];
    const offer = offeredColumns(columns, filter).find(({ column }) => column.name === to);
    if (!offer) throw new Error(`No column is called ${to}.`);
    return filterMoved(filter, offer, { from, columns, parameters, saved });
  };

  it("takes its name, but for one a person gave, and keeps a saved address", () => {
    expect(moved(status, "Country").change).toMatchObject({ name: "Country", slug: "country" });
    expect(moved({ ...status, name: "Status 2" }, "Country").change.name).toBe("Country");
    expect(moved(status, "Name").change.name).toBe("Name 2");
    expect(moved(status, "Country", { saved: true }).change).not.toHaveProperty("slug");
    for (const name of ["State", "Status now", "Status2"])
      expect(moved({ ...status, name }, "Country").change).not.toHaveProperty("name");
    // Wired nowhere any more, it is still called after a column.
    expect(moved(status, "Country", { wired: "" }).change.name).toBe("Country");
  });

  it("keeps a condition that fits, and neither a default nor a list of the other column's", () => {
    const list = { source: "list" as const, options: [{ value: "Paid" }] };
    const filter = { ...status, operator: "not-equals" as const, values: list, default: ["Paid"] };
    const { change, keepsList } = moved(filter, "Country");
    expect(change).toMatchObject({ values: { source: "targets" }, default: undefined });
    expect("default" in change).toBe(true);
    expect(change).not.toHaveProperty("operator");
    expect(keepsList).toBe(false);
  });

  it("asks what the column's kind does where its own does not fit", () => {
    const filter = { ...status, operator: "contains" as const, default: ["Paid"] };
    expect(moved(filter, "Created at").change).toEqual({
      name: "Created at",
      slug: "created-at",
      type: "date-range",
      operator: undefined,
      multiple: undefined,
      values: undefined,
      default: undefined,
    });
  });

  it("asks what its row counts, on its own column too", () => {
    const field = { schema: null, table: "orders", column: "status" };
    const cards = [
      bySql("a", { kind: "field-filter", field }, [
        { parameterId: "status", target: { type: "tag", name: "state" } },
      ]),
    ];
    const filter = { ...status, multiple: undefined, operator: "not-equals" as const };
    const columns = dashboardColumns(cards);
    const from = filteredBy(filter, cards, columns);
    expect([from.column?.name, from.count]).toEqual(["Status", 0]);
    const [offer] = offeredColumns(columns, filter);
    if (!offer) throw new Error("There is no column.");
    expect(offer.wiring.size).toBe(1);
    const { change } = filterMoved(filter, offer, {
      from,
      columns,
      parameters: [filter],
      saved: false,
    });
    expect(filteredBy({ ...filter, ...change }, cards, columns).count).toBe(1);
    expect(change).not.toHaveProperty("name");
  });

  it("changes nothing but the wires where it is its own column", () => {
    expect(moved({ ...status, default: ["Paid"] }, "Status")).toEqual({
      change: {},
      keepsList: true,
    });
  });
});

it("keeps a period on another date, and a day a day", () => {
  const cards = [reading("a", "orders")];
  const columns = dashboardColumns(cards);
  const period = parameter("Signed up", "date-range", { default: "last-30-day" });
  const day = parameter("Signed up", "date", { operator: "less-than", default: "2026-01-01" });
  for (const filter of [period, day]) {
    const offer = named(cards, "Created at", filter);
    const from = filteredBy(filter, cards, columns);
    expect(
      filterMoved(filter, offer, { from, columns, parameters: [filter], saved: true }),
    ).toEqual({ change: {}, keepsList: true });
  }
});

it("wires one target of a column on each card", () => {
  expect([...named([reading("a", "orders")], "Status").wiring]).toEqual([
    ["a", columnTarget("status")],
  ]);
});
