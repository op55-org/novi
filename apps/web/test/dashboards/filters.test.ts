import type {
  FieldOrigin,
  Parameter,
  ParameterValue,
  Question,
  ResultColumn,
  TemplateTag,
  TimeUnit,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import { parseExactJson } from "../../src/app/search.ts";
import {
  decodeValue,
  encodeValue,
  needsValue,
  PAGE_KEYS,
  pageValue,
  readValues,
  resetValues,
  slugFor,
  uniqueName,
  withPageValue,
  writeValue,
} from "../../src/features/dashboards/filters.ts";
import {
  autoWire,
  type CardTargets,
  clickFilters,
  columnName,
  startFilter,
  targetFor,
  targetsFor,
} from "../../src/features/dashboards/wiring.ts";
import { DATASOURCE, metadata, ordersQuery } from "../questions/fixtures.tsx";
import { columnTarget, parameter } from "./fixtures.ts";

describe("filters in the address", () => {
  const status = parameter("Status", "text", { multiple: true });
  const total = parameter("Total", "number");
  const gift = parameter("Gift", "boolean");
  const day = parameter("Day", "date");
  const created = parameter("Created at", "date-range");

  it("writes each kind of value and reads it back", () => {
    const cases: [Parameter, ParameterValue][] = [
      [status, ["Paid", "Shipped"]],
      [total, 250],
      [gift, false],
      [day, "2026-03-01"],
      [
        created,
        { type: "relative", direction: "last", amount: 30, unit: "day", includeCurrent: false },
      ],
      [
        created,
        {
          type: "relative",
          direction: "current",
          amount: 1,
          unit: "quarter",
          includeCurrent: true,
        },
      ],
      [created, { type: "absolute", from: "2026-01-01", to: null }],
    ];
    for (const [filter, value] of cases) {
      const search = writeValue({ tab: "x" }, filter, value);
      expect(search.tab).toBe("x");
      expect(readValues([filter], search)).toEqual({ [filter.id]: value });
    }
    expect(
      encodeValue(created, {
        type: "relative",
        direction: "last",
        amount: 30,
        unit: "day",
        includeCurrent: true,
      }),
    ).toBe("last-30-day-incl");
    expect(encodeValue(created, { type: "absolute", from: "2026-01-01", to: "2026-01-31" })).toBe(
      "2026-01-01~2026-01-31",
    );
  });

  it("reads numbers and yes or no from the text an address holds", () => {
    expect(decodeValue(total, 12.5)).toBe(12.5);
    expect(decodeValue(total, " 12.50 ")).toBe("12.50");
    expect(decodeValue(gift, "true")).toBe(true);
    expect(decodeValue(status, ["Paid", 3])).toEqual(["Paid", "3"]);
  });

  it("keeps every digit of a number a double would change, through the address and back", () => {
    const large = "9007199254740993";
    const long = "0.12345678901234567891";
    const several = { ...total, multiple: true };
    expect(decodeValue(total, large)).toBe(large);
    expect(decodeValue(several, [long, 3])).toEqual([long, 3]);
    for (const value of [large, long, [large, long]] as ParameterValue[]) {
      expect(readValues([several], writeValue({}, several, value))).toEqual({ [total.id]: value });
    }
    // One a double holds is written as a number, so the address stays plain.
    expect(writeValue({}, total, "250")).toEqual({ total: 250 });
    // The address itself: a bare number keeps its digits; one a double holds is a number.
    expect(parseExactJson(large)).toBe(large);
    expect(parseExactJson(`[${large}, 2, "${long}"]`)).toEqual([large, 2, long]);
    expect(parseExactJson(long)).toBe(long);
    expect(parseExactJson("12.5")).toBe(12.5);
    expect(parseExactJson('"9007199254740993"')).toBe(large);
  });

  it("leaves out a value that does not fit its filter, so the default holds", () => {
    expect(decodeValue(total, "many")).toBeUndefined();
    expect(decodeValue(day, "March")).toBeUndefined();
    expect(decodeValue(created, "last-30-fortnight")).toBeUndefined();
    expect(decodeValue(created, "~")).toBeUndefined();
    expect(decodeValue(gift, "maybe")).toBeUndefined();
    expect(readValues([total], { total: "many" })).toEqual({});
    // More values than its comparison takes, which its cards would refuse.
    expect(decodeValue(total, [1, 2])).toBeUndefined();
  });

  it("keeps a filter that was cleared as cleared, and leaves one out only for its default", () => {
    const withDefault = parameter("Status", "text", { default: "Paid" });
    expect(writeValue({}, withDefault, null)).toEqual({ status: "" });
    expect(readValues([withDefault], { status: "" })).toEqual({ [withDefault.id]: null });
    // A card's SQL may have a default where the filter has none.
    expect(writeValue({ status: "Paid" }, status, null)).toEqual({ status: "" });
    expect(readValues([status], { status: "" })).toEqual({ [status.id]: null });
    expect(writeValue({ status: "Paid" }, withDefault, undefined)).toEqual({});
  });

  it("opens a report with exact values and drops the saved value when that filter changes", () => {
    const parameters = [status, total, gift];
    const values = {
      [status.id]: [" first ", "last"],
      [total.id]: "9007199254740993",
      [gift.id]: null,
    };
    const search = { "~tab": "tab", "~values": parseExactJson(JSON.stringify(values)) };
    expect(readValues(parameters, search)).toEqual(values);
    const changed = writeValue(search, total, 12);
    expect(readValues(parameters, changed)).toEqual({ ...values, [total.id]: 12 });
    expect(readValues(parameters, writeValue(changed, total, undefined))).not.toHaveProperty(
      total.id,
    );
    expect(resetValues(search, parameters)).toEqual({ "~tab": "tab" });
    expect(readValues(parameters, search)).toEqual(values);
  });

  it("resets every filter and keeps the page's own keys", () => {
    expect(
      resetValues({ status: "Paid", total: 3, "~tab": "t", "~refresh": 5 }, [status, total]),
    ).toEqual({ "~tab": "t", "~refresh": 5 });
  });

  it("keeps the page's own keys where no filter's slug can be, whatever a filter is called", () => {
    // A slug is `[a-z0-9_-]`: none can begin with the page's `~`.
    for (const key of Object.values(PAGE_KEYS)) expect(key.startsWith("~")).toBe(true);
    const named = ["tab", "refresh", "add", "expand"].map((slug) =>
      parameter(slug, "text", { slug }),
    );
    const search = { tab: "North", refresh: "x", add: "a", expand: "e", "~expand": "card" };
    expect(readValues(named, search)).toEqual(
      Object.fromEntries(named.map((each, index) => [each.id, ["North", "x", "a", "e"][index]])),
    );
    expect(pageValue(search, "expand", named)).toBe("card");
    expect(pageValue(search, "tab", named)).toBeUndefined();
    expect(withPageValue(search, "expand", undefined, named)).toEqual({
      tab: "North",
      refresh: "x",
      add: "a",
      expand: "e",
    });
  });

  it("reads the tab and auto-refresh of an older address where no filter is called that", () => {
    expect(pageValue({ tab: "t2", refresh: 5 }, "tab", [status])).toBe("t2");
    expect(pageValue({ tab: "t2", refresh: 5 }, "refresh", [status])).toBe(5);
    // Written again, it moves to the page's own key.
    expect(withPageValue({ tab: "t2", status: "Paid" }, "tab", "t3", [status])).toEqual({
      "~tab": "t3",
      status: "Paid",
    });
    // A filter called tab keeps its value; the page's key wins over an older one.
    const tabFilter = parameter("Tab", "text", { slug: "tab" });
    expect(pageValue({ tab: "North" }, "tab", [tabFilter])).toBeUndefined();
    expect(pageValue({ tab: "t2", "~tab": "t3" }, "tab", [status])).toBe("t3");
    // Never an older address's key for the page's other values.
    expect(pageValue({ expand: "card" }, "expand", [status])).toBeUndefined();
  });

  it("knows when a required filter waits for a value", () => {
    const required = parameter("Status", "text", { required: true });
    expect(needsValue(required, {})).toBe(true);
    expect(needsValue(required, { [required.id]: "Paid" })).toBe(false);
    expect(needsValue({ ...required, default: "Paid" }, {})).toBe(false);
  });

  it("names filters uniquely, with slugs clear of an older address's page keys", () => {
    expect(slugFor("Created at", [])).toBe("created-at");
    expect(slugFor("Tab", [])).toBe("tab-2");
    expect(slugFor("Créé", ["cree"])).toBe("cree-2");
    expect(slugFor("!!!", [])).toBe("filter");
    expect(uniqueName("Status", ["status"])).toBe("Status 2");
  });
});

const question = (query: Question["query"]): Question => ({
  id: "0193b000-0000-7000-8000-00000000aaaa",
  name: "Orders",
  description: null,
  collectionId: null,
  dashboardId: null,
  datasourceId: DATASOURCE,
  query,
  visualization: { type: "auto", settings: {} },
  resultColumns: [],
  revision: 1,
  archived: false,
  createdBy: null,
  updatedBy: null,
  createdAt: "2026-12-05T10:00:00.000Z",
  updatedAt: "2026-12-05T10:00:00.000Z",
  actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
  canEditQuery: true,
  audience: { kind: "everyone" },
});

describe("wiring a filter", () => {
  it("offers a question's columns of the filter's type, from the query library", () => {
    const choices = targetsFor(question(ordersQuery()), metadata, { type: "text" });
    const labels = choices.map((choice) => choice.label);
    expect(labels).toContain("Status");
    expect(labels).toContain("Customer → Name");
    expect(labels).not.toContain("Total");
    const status = choices.find((choice) => choice.label === "Status");
    expect(status).toMatchObject({ target: columnTarget("status"), rank: 0 });
  });

  it("offers a SQL question's variables of the filter's type", () => {
    const sql: Question["query"] = {
      type: "native",
      version: ordersQuery().version,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "select * from orders where status = {{status}} and total > {{least}}",
      tags: [
        { name: "status", type: "text", displayName: "Status" },
        { name: "least", type: "number" },
      ],
    } as Question["query"];
    expect(targetsFor(question(sql), undefined, { type: "text" })).toEqual([
      {
        target: { type: "tag", name: "status" },
        label: "Status",
        datasourceId: DATASOURCE,
        rank: 1,
      },
    ]);
    expect(
      targetsFor(question(sql), undefined, { type: "number" }).map((choice) => choice.label),
    ).toEqual(["{{least}}"]);
  });

  it("offers only SQL field filters with the dashboard comparison", () => {
    const sql: Question["query"] = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "select * from orders where {{status}}",
      tags: [
        {
          name: "status",
          type: "text",
          kind: "field-filter",
          operator: "not-equals",
          field: { schema: null, table: "orders", column: "status" },
        },
      ],
    };
    expect(targetsFor(question(sql), undefined, { type: "text" })).toEqual([]);
    expect(
      targetsFor(question(sql), undefined, { type: "text", operator: "not-equals" }),
    ).toHaveLength(1);
  });

  it("starts a filter of text with several values, or with one where every card takes one", () => {
    const taking = (cardId: string, tag: Partial<TemplateTag>) => ({
      cardId,
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: DATASOURCE,
        text: "select * from orders where status in ({{status}})",
        tags: [{ name: "status", type: "text", kind: "value", ...tag }],
      } satisfies Question["query"],
    });
    const start = (cards: ReturnType<typeof taking>[]) => {
      const { start, wiring } = startFilter(
        "text",
        (asks) =>
          cards.map(({ cardId, query }) => ({
            cardId,
            targets: targetsFor(question(query), undefined, asks),
          })),
        "Category",
      );
      return { several: start.multiple === true, wired: [...wiring.keys()] };
    };
    const [one, many] = [taking("one", {}), taking("many", { multiple: true })];
    expect(start([many])).toEqual({ several: true, wired: ["many"] });
    expect(start([one])).toEqual({ several: false, wired: ["one"] });
    // Never wired to a card that would refuse it.
    expect(start([one, many])).toEqual({ several: true, wired: ["many"] });
    expect(start([taking("number", { type: "number" })])).toEqual({ several: true, wired: [] });
  });

  it("wires a filter on a field to a SQL field filter on that field, as to its column", () => {
    const created = { schema: null, table: "orders", column: "created_at" };
    const sql: Question["query"] = {
      type: "native",
      version: ordersQuery().version,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "select count(*) from orders where {{when}}",
      tags: [{ name: "when", kind: "field-filter", type: "date-range", field: created }],
    };
    const choices = targetsFor(question(sql), undefined, { type: "date-range" });
    expect(choices).toEqual([
      {
        target: { type: "tag", name: "when" },
        label: "{{when}}",
        field: created,
        datasourceId: DATASOURCE,
        rank: 1,
      },
    ]);
    const cards: CardTargets[] = [
      {
        cardId: "built",
        targets: [
          {
            target: columnTarget("created_at"),
            label: "Created at",
            field: created,
            datasourceId: DATASOURCE,
            rank: 1,
          },
        ],
      },
      { cardId: "sql", targets: choices },
    ];
    const wired = autoWire(cards, "Date range");
    expect(wired.name).toBe("Created at");
    expect([...wired.wiring]).toEqual([
      ["built", columnTarget("created_at")],
      ["sql", { type: "tag", name: "when" }],
    ]);
  });

  it("wires a new filter to the column most questions have of their own, named after it", () => {
    const status = { schema: null, table: "orders", column: "status" };
    const name = { schema: null, table: "customers", column: "name", via: ["customer_id"] };
    const ownName = { schema: null, table: "customers", column: "name" };
    const cards: CardTargets[] = [
      {
        cardId: "orders",
        targets: [
          {
            target: columnTarget("status"),
            label: "Status",
            field: status,
            datasourceId: DATASOURCE,
            rank: 0,
          },
          {
            target: columnTarget("name"),
            label: "Customer → Name",
            field: name,
            datasourceId: DATASOURCE,
            rank: 1,
          },
        ],
      },
      {
        cardId: "by-status",
        targets: [
          {
            target: columnTarget("status"),
            label: "Status",
            field: status,
            datasourceId: DATASOURCE,
            rank: 0,
          },
        ],
      },
      {
        cardId: "customers",
        targets: [
          {
            target: columnTarget("name"),
            label: "Name",
            field: ownName,
            datasourceId: DATASOURCE,
            rank: 1,
          },
        ],
      },
      {
        cardId: "sql",
        targets: [
          {
            target: { type: "tag", name: "region" },
            label: "{{region}}",
            datasourceId: DATASOURCE,
            rank: 1,
          },
        ],
      },
    ];
    const wired = autoWire(cards, "Category");
    expect(wired.name).toBe("Status");
    expect([...wired.wiring.keys()]).toEqual(["orders", "by-status"]);

    // With Status taken by another filter, the next one goes to the customer's name.
    const next = autoWire(cards, "Category", new Map([["orders", [columnTarget("status")]]]));
    expect(next.name).toBe("Name");
    expect(next.wiring.get("orders")).toEqual(columnTarget("name"));
    expect(next.wiring.get("customers")).toEqual(columnTarget("name"));

    expect(autoWire([], "Date range")).toEqual({ name: "Date range", wiring: new Map() });
  });

  it("leaves a card alone when two keys reach the field equally, and wires the one that is its own", () => {
    const country = { schema: null, table: "addresses", column: "country" };
    const shipTo = { ...country, via: ["ship_to_id"] };
    const billTo = { ...country, via: ["bill_to_id"] };
    const cards: CardTargets[] = [
      {
        cardId: "addresses",
        targets: [
          {
            target: columnTarget("country"),
            label: "Country",
            field: country,
            datasourceId: DATASOURCE,
            rank: 0,
          },
        ],
      },
      {
        cardId: "shipments",
        targets: [
          {
            target: columnTarget("ship"),
            label: "Ship to → Country",
            field: shipTo,
            datasourceId: DATASOURCE,
            rank: 0,
          },
          {
            target: columnTarget("bill"),
            label: "Bill to → Country",
            field: billTo,
            datasourceId: DATASOURCE,
            rank: 0,
          },
        ],
      },
    ];
    const wired = autoWire(cards, "Country");
    expect(wired.name).toBe("Country");
    expect([...wired.wiring.entries()]).toEqual([["addresses", columnTarget("country")]]);
    // Its own column is nearer than any reached through a key.
    const own = {
      target: columnTarget("own"),
      label: "Country",
      field: country,
      datasourceId: DATASOURCE,
      rank: 0,
    };
    expect(
      targetFor([...(cards[1]?.targets ?? []), own], { field: country, datasourceId: DATASOURCE }),
    ).toBe(own);
  });

  it("wires a field of one data source on questions of two, and never a table of its name of another", () => {
    const LEDGER = "0193a000-0000-7000-8000-0000000000c1";
    const COPY = "0193a000-0000-7000-8000-0000000000a2";
    const tier = { schema: null, table: "accounts", column: "tier" };
    const choice = (target: string, label: string, field: FieldOrigin, datasourceId: string) => ({
      target: columnTarget(target),
      label,
      field,
      datasourceId,
      rank: 0,
    });
    const cards: CardTargets[] = [
      // A question of Ledger reading its `accounts`.
      { cardId: "ledger", targets: [choice("tier", "Tier", tier, LEDGER)] },
      // A question of the shop joining Ledger's `accounts`.
      {
        cardId: "shop",
        targets: [
          choice("accounts_tier", "Accounts → Tier", { ...tier, datasourceId: LEDGER }, DATASOURCE),
        ],
      },
      // A question of the shop's own table of that name.
      { cardId: "shop-own", targets: [choice("tier", "Tier", tier, DATASOURCE)] },
    ];
    const wired = autoWire(cards, "Tier");
    expect([...wired.wiring.entries()]).toEqual([
      ["ledger", columnTarget("tier")],
      ["shop", columnTarget("accounts_tier")],
    ]);
    expect(
      targetFor(cards[2]?.targets ?? [], { field: tier, datasourceId: LEDGER }),
    ).toBeUndefined();

    // Two tables of one name in two data sources are two fields.
    const status = { schema: null, table: "orders", column: "status" };
    const copies: CardTargets[] = [
      { cardId: "shop", targets: [choice("status", "Status", status, DATASOURCE)] },
      { cardId: "copy", targets: [choice("status", "Status", status, COPY)] },
    ];
    expect([...autoWire(copies, "Status").wiring.keys()]).toEqual(["shop"]);
  });

  it("names a filter after the column, not the path to it", () => {
    expect(columnName("Product → Category")).toBe("Category");
    expect(columnName("{{status}}")).toBe("status");
  });
});

describe("what a click filters", () => {
  const statusColumn = {
    name: "status",
    displayName: "Status",
    baseType: "string",
    field: { schema: null, table: "orders", column: "status" },
  } as ResultColumn;
  const createdColumn = {
    name: "created_at",
    displayName: "Created at",
    baseType: "datetime",
    field: { schema: null, table: "orders", column: "created_at" },
  } as ResultColumn;
  const format = (value: string | number | boolean) => String(value);
  const formatRange = (from: string, to: string) => `${from} – ${to}`;

  it("sets a filter wired to the clicked column's field, as one value or a list", () => {
    const one = parameter("Status", "text");
    const several = parameter("State", "text", { multiple: true });
    const other = parameter("Name", "text");
    const found = clickFilters(
      [{ column: "status", value: "Paid" }],
      [statusColumn],
      [
        { parameter: one, field: statusColumn.field },
        { parameter: several, field: statusColumn.field },
        { parameter: other, field: { schema: null, table: "customers", column: "name" } },
      ],
      format,
      formatRange,
      "UTC",
    );
    expect(found).toEqual([
      { parameter: one, value: "Paid", label: "Status is Paid" },
      { parameter: several, value: ["Paid"], label: "State is Paid" },
    ]);
  });

  it("sets only the filter wired to the clicked column, though another key reaches the same table", () => {
    const country = { schema: null, table: "addresses", column: "country" };
    const shipColumn = {
      name: "ship_country",
      displayName: "Ship to → Country",
      baseType: "string",
      field: { ...country, via: ["ship_to_id"] },
    } as ResultColumn;
    const shipping = parameter("Shipping country", "text");
    const billing = parameter("Billing country", "text");
    const found = clickFilters(
      [{ column: "ship_country", value: "France" }],
      [shipColumn],
      [
        { parameter: billing, field: { ...country, via: ["bill_to_id"] } },
        { parameter: shipping, field: { ...country, via: ["ship_to_id"] } },
      ],
      format,
      formatRange,
      "UTC",
    );
    expect(found.map((each) => each.parameter.name)).toEqual(["Shipping country"]);
  });

  it("sets a number filter to the digits clicked, never through a double", () => {
    const id = parameter("Customer", "number");
    const customerColumn = {
      name: "customer_id",
      displayName: "Customer ID",
      baseType: "integer",
      field: { schema: null, table: "orders", column: "customer_id" },
    } as ResultColumn;
    const found = clickFilters(
      [{ column: "customer_id", value: "9007199254740993" }],
      [customerColumn],
      [{ parameter: id, field: customerColumn.field }],
      format,
      formatRange,
      "UTC",
    );
    expect(found.map((each) => each.value)).toEqual(["9007199254740993"]);
  });

  it("sets a date range from a brushed range, and nothing from a value it cannot take", () => {
    const created = parameter("Created at", "date-range");
    const between = parameter("Status", "text", { operator: "contains" });
    const found = clickFilters(
      [
        { column: "created_at", from: "2026-03-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z" },
        { column: "status", value: "Paid" },
      ],
      [createdColumn, statusColumn],
      [
        { parameter: created, field: createdColumn.field },
        { parameter: between, field: statusColumn.field },
      ],
      format,
      formatRange,
      "UTC",
    );
    expect(found).toEqual([
      {
        parameter: created,
        value: {
          type: "absolute",
          from: "2026-03-01T00:00:00.000Z",
          to: "2026-04-01T00:00:00.000Z",
        },
        label: "Created at: 2026-03-01T00:00:00.000Z – 2026-04-01T00:00:00.000Z",
      },
    ]);
  });

  it("sets a date range only where one says the buckets clicked, as the drill to their rows does", () => {
    // Chatham's clock goes back from 03:45 to 02:45 on 5 April 2026: its 02:00 hour is 12:15 to
    // 13:15 UTC and again from 14:00 to 14:15, after a part of its 03:00 hour.
    const created = parameter("Created at", "date-range");
    const taken = (from: string, to: string, unit: TimeUnit | undefined, timeZone: string) =>
      clickFilters(
        [{ column: "created_at", from: Date.parse(from), to: Date.parse(to) }],
        [{ ...createdColumn, unit } as ResultColumn],
        [{ parameter: created, field: createdColumn.field }],
        format,
        formatRange,
        timeZone,
      ).length;
    const CHATHAM = "Pacific/Chatham";
    const twice = ["2026-04-04T12:15:00Z", "2026-04-04T13:15:00Z"] as const;
    expect(taken(...twice, "hour", CHATHAM)).toBe(0);
    // Nor a brush that ends in it; one that holds both of its parts does.
    expect(taken("2026-04-04T10:15:00Z", "2026-04-04T13:15:00Z", "hour", CHATHAM)).toBe(0);
    expect(taken("2026-04-04T10:15:00Z", "2026-04-04T17:15:00Z", "hour", CHATHAM)).toBe(1);
    // An hour that comes once, the day it is in, and New York's two 01:00 hours end to end.
    expect(taken("2026-04-04T11:15:00Z", "2026-04-04T12:15:00Z", "hour", CHATHAM)).toBe(1);
    expect(taken("2026-04-04T10:15:00Z", "2026-04-05T11:15:00Z", "day", CHATHAM)).toBe(1);
    expect(taken("2026-11-01T05:00:00Z", "2026-11-01T07:00:00Z", "hour", "America/New_York")).toBe(
      1,
    );
    // A brush of times that were put in no buckets is a range as it is.
    expect(taken(...twice, undefined, CHATHAM)).toBe(1);
  });
});
