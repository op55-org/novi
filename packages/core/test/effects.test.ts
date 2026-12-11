import { describe, expect, it } from "vitest";
import {
  attr,
  call,
  col,
  type DataGrant,
  decidingTables,
  EVERYONE_GROUP_ID,
  type GrantChangeEffect,
  type GrantedPlaces,
  type GroupOverlap,
  grantChangeEffect,
  groupGrantAt,
} from "../src/index.ts";

/**
 * What a change to one group's grants does to the people in it, against a
 * wider grant in another group that holds all of them, some of them, or
 * none of them: the effect the permissions screens say when a change is
 * saved, and beside a standing exception.
 */

const source = "ds-1";
const sales = "g-sales";
const wide = "g-wide";
const orders = { tableId: "t-orders", schema: "public" };
const customers = { tableId: "t-customers", schema: "public" };
const tables = [orders, customers];
const policy = call("=", [col("region"), attr("region")]);

const grant = (
  groupId: string,
  scope: DataGrant["scope"],
  level: DataGrant["level"],
  extra: Partial<DataGrant> = {},
): DataGrant => ({ groupId, datasourceId: source, scope, level, ...extra });

const onOrders = { kind: "table" as const, tableId: orders.tableId };
const wholeSource = { kind: "source" as const };

/** Each kind of change to Sales's grants: what Sales had, and what it has after. */
const CHANGES: { kind: string; before: DataGrant[]; after: DataGrant[] }[] = [
  {
    kind: "a level",
    before: [grant(sales, wholeSource, "view")],
    after: [grant(sales, wholeSource, "query")],
  },
  {
    kind: "a table's exception",
    before: [grant(sales, wholeSource, "view")],
    after: [grant(sales, wholeSource, "view"), grant(sales, onOrders, "query")],
  },
  {
    kind: "a row policy",
    before: [grant(sales, wholeSource, "view"), grant(sales, onOrders, "query")],
    after: [
      grant(sales, wholeSource, "view"),
      grant(sales, onOrders, "query", { rowPolicy: policy }),
    ],
  },
  {
    kind: "a native grant",
    before: [grant(sales, wholeSource, "query")],
    after: [grant(sales, wholeSource, "query", { native: true })],
  },
];

/** The wider grant, given to a group that holds all, some, or none of Sales's members. */
const WIDER = (groupId: string) => [grant(groupId, wholeSource, "query", { native: true })];

const OVERLAPS: {
  holds: string;
  groupId: string;
  overlap: GroupOverlap;
  effect: GrantChangeEffect;
}[] = [
  {
    holds: "Everyone, who holds every member",
    groupId: EVERYONE_GROUP_ID,
    overlap: { groupId: sales, within: [], sharing: [] },
    effect: { kind: "nothing", groupId: EVERYONE_GROUP_ID },
  },
  {
    holds: "another group that holds every member",
    groupId: wide,
    overlap: { groupId: sales, within: [wide], sharing: [] },
    effect: { kind: "nothing", groupId: wide },
  },
  {
    holds: "another group that holds some of them",
    groupId: wide,
    overlap: { groupId: sales, within: [], sharing: [wide] },
    effect: { kind: "some", groupIds: [wide] },
  },
  {
    holds: "another group that holds none of them",
    groupId: wide,
    overlap: { groupId: sales, within: [], sharing: [] },
    effect: { kind: "changes" },
  },
];

describe("what a change to a group's grants does", () => {
  for (const change of CHANGES) {
    for (const wider of OVERLAPS) {
      it(`${change.kind}, against a wider grant in ${wider.holds}`, () => {
        const others = WIDER(wider.groupId);
        expect(
          grantChangeEffect(
            [...others, ...change.before],
            [...others, ...change.after],
            sales,
            source,
            tables,
            wider.overlap,
          ),
        ).toEqual(wider.effect);
      });
    }
    it(`${change.kind}, with no wider grant anywhere`, () => {
      expect(
        grantChangeEffect(change.before, change.after, sales, source, tables, {
          groupId: sales,
          within: [wide],
          sharing: [],
        }),
      ).toEqual({ kind: "changes" });
    });
  }

  it("changes nothing for anyone when the group's own wider grant gives the same", () => {
    const before = [grant(sales, wholeSource, "query")];
    const after = [...before, grant(sales, onOrders, "query")];
    expect(grantChangeEffect(before, after, sales, source, tables, undefined)).toEqual({
      kind: "own",
    });
  });

  it("does not count a wider group that gives less than the change does", () => {
    // Everyone sees saved questions; Sales may now build on Orders: that is new for Sales.
    const others = [grant(EVERYONE_GROUP_ID, wholeSource, "view")];
    const effect = grantChangeEffect(
      [...others],
      [...others, grant(sales, onOrders, "query")],
      sales,
      source,
      tables,
      undefined,
    );
    expect(effect).toEqual({ kind: "changes" });
  });

  it("does not count a wider group whose every row is limited by its own policy", () => {
    // Everyone builds on Orders but only its own rows: a policy for Sales still changes what it sees.
    const others = [
      grant(EVERYONE_GROUP_ID, wholeSource, "query"),
      grant(EVERYONE_GROUP_ID, onOrders, "query", {
        rowPolicy: call("=", [col("id"), attr("id")]),
      }),
    ];
    const effect = grantChangeEffect(
      [...others, grant(sales, wholeSource, "query")],
      [
        ...others,
        grant(sales, wholeSource, "query"),
        grant(sales, onOrders, "query", { rowPolicy: policy }),
      ],
      sales,
      source,
      tables,
      undefined,
    );
    expect(effect).toEqual({ kind: "changes" });
  });

  it("names the wider group's grant that decides at the place changed", () => {
    const grants = [
      grant(EVERYONE_GROUP_ID, wholeSource, "query"),
      grant(EVERYONE_GROUP_ID, { kind: "schema", schema: "public" }, "view"),
    ];
    expect(groupGrantAt(grants, EVERYONE_GROUP_ID, source, onOrders, "public")).toEqual(grants[1]);
    expect(groupGrantAt(grants, EVERYONE_GROUP_ID, source, wholeSource, null)).toEqual(grants[0]);
    expect(groupGrantAt(grants, wide, source, onOrders, "public")).toBeUndefined();
  });
});

describe("the tables that decide a change, without every table", () => {
  /**
   * A source whose schemas hold one table, two, and none, with a table in
   * no schema: so a schema's every table can be named by grants, a schema
   * can hold nothing, and every table can be in a schema a grant names.
   */
  const catalog = [
    { tableId: "t-a1", schema: "a" },
    { tableId: "t-b1", schema: "b" },
    { tableId: "t-b2", schema: "b" },
    { tableId: "t-x", schema: null },
  ];
  const schemaNames = ["a", "b", "c"];
  const groups = [sales, wide, "g-other", EVERYONE_GROUP_ID];
  const levels: DataGrant["level"][] = ["none", "view", "query"];
  const overlap: GroupOverlap = { groupId: sales, within: [wide], sharing: ["g-other"] };

  /** A small seeded generator, so a failure names grants that can be read again. */
  function random(seed: number) {
    let state = seed;
    return (n: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state % n;
    };
  }

  function grantsFrom(pick: (n: number) => number): DataGrant[] {
    const scopes: DataGrant["scope"][] = [
      wholeSource,
      ...schemaNames.map((schema) => ({ kind: "schema" as const, schema })),
      ...catalog.map((table) => ({ kind: "table" as const, tableId: table.tableId })),
      { kind: "table", tableId: "t-gone" },
    ];
    const out: DataGrant[] = [];
    for (const groupId of groups) {
      for (const scope of scopes) {
        if (pick(3) !== 0) continue;
        const level = levels[pick(3)] ?? "none";
        const extra: Partial<DataGrant> =
          scope.kind === "table" && level !== "none" && pick(3) === 0
            ? { rowPolicy: policy }
            : scope.kind === "source" && level === "query" && pick(2) === 0
              ? { native: true }
              : {};
        out.push(grant(groupId, scope, level, extra));
      }
    }
    return out;
  }

  function placesOf(tables: typeof catalog, counts: Map<string, number>): GrantedPlaces {
    return {
      tables: new Map(tables.map((table) => [table.tableId, table.schema])),
      schemas: counts,
      tableCount: catalog.length,
    };
  }

  const counts = new Map(
    schemaNames.map((schema) => [
      schema,
      catalog.filter((table) => table.schema === schema).length,
    ]),
  );

  it("decides as every table does, over many changes", () => {
    const pick = random(7);
    let compared = 0;
    for (let round = 0; round < 2000; round += 1) {
      const others = grantsFrom(pick).filter((each) => each.groupId !== sales);
      const before = [...others, ...grantsFrom(pick).filter((each) => each.groupId === sales)];
      const after = [...others, ...grantsFrom(pick).filter((each) => each.groupId === sales)];
      const named = [...before, ...after].flatMap((each) =>
        each.scope.kind === "table" ? [each.scope.tableId] : [],
      );
      const places = placesOf(
        catalog.filter((table) => named.includes(table.tableId)),
        counts,
      );
      const deciding = decidingTables([...before, ...after], source, places);
      expect(
        grantChangeEffect(before, after, sales, source, deciding, overlap),
        JSON.stringify({ before, after }),
      ).toEqual(grantChangeEffect(before, after, sales, source, catalog, overlap));
      compared += 1;
    }
    expect(compared).toBe(2000);
  });

  /** Changes each stand-in decides: what they do shows only on tables no grant names. */
  const DECIDED_BY_STAND_INS: { kind: string; before: DataGrant[]; after: DataGrant[] }[] = [
    {
      // The source's level stays none: the exception on t-a1 lowers it before and after.
      kind: "the rest of the tables, through the source's grant",
      before: [
        grant(sales, wholeSource, "query"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
      after: [
        grant(sales, wholeSource, "view"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
    },
    {
      kind: "a schema's tables no grant names, through its grant",
      before: [
        grant(sales, wholeSource, "query"),
        grant(sales, { kind: "schema", schema: "b" }, "query"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
      after: [
        grant(sales, wholeSource, "query"),
        grant(sales, { kind: "schema", schema: "b" }, "view"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
    },
  ];

  for (const change of DECIDED_BY_STAND_INS) {
    it(`decides a change to ${change.kind} as every table does`, () => {
      const all = [...change.before, ...change.after];
      const places = placesOf(
        catalog.filter((table) =>
          all.some((each) => each.scope.kind === "table" && each.scope.tableId === table.tableId),
        ),
        counts,
      );
      const effect = grantChangeEffect(
        change.before,
        change.after,
        sales,
        source,
        catalog,
        overlap,
      );
      expect(effect).toEqual({ kind: "changes" });
      expect(
        grantChangeEffect(
          change.before,
          change.after,
          sales,
          source,
          decidingTables(all, source, places),
          overlap,
        ),
      ).toEqual(effect);
    });
  }

  it("stands in for a schema only while it holds a table no grant names", () => {
    const onA1 = grant(sales, { kind: "table", tableId: "t-a1" }, "view");
    const onA = grant(sales, { kind: "schema", schema: "a" }, "query");
    const onC = grant(sales, { kind: "schema", schema: "c" }, "query");
    const places = placesOf([catalog[0] as (typeof catalog)[number]], counts);
    expect(decidingTables([onA1, onA, onC], source, places).map((each) => each.tableId)).toEqual([
      "t-a1",
      "\u0000rest",
    ]);
  });

  it("keeps a stand-in where a schema's count is not known", () => {
    const onD = grant(sales, { kind: "schema", schema: "d" }, "query");
    const deciding = decidingTables([onD], source, placesOf([], counts));
    expect(deciding).toEqual([
      { tableId: "\u0000schema\u0000d", schema: "d" },
      { tableId: "\u0000rest", schema: null },
    ]);
  });
});
